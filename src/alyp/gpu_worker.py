import multiprocessing
import sys
from multiprocessing.shared_memory import SharedMemory
from pathlib import Path

import numpy as np

from ._vision_native import same_canvas
from .inference_runtime import PROVIDERS, cuda_package
from .resources import configure_opencv

MASK_BYTES = 480 * 832


def _serve(channel, backend, options, runtime_dir):
    memory = None
    model = previous_mask = None
    try:
        if runtime_dir is not None:
            sys.path.insert(0, str(runtime_dir))
        configure_opencv()
        from .vision import Vision, ort

        if runtime_dir is not None and not Path(ort.__file__).resolve().is_relative_to(runtime_dir.resolve()):
            raise RuntimeError("The bundled CUDA runtime could not be loaded")

        model = Vision(backend, **options)
        channel.send((True, None))
        while True:
            command, args = channel.recv()
            if command == "close":
                break
            if command == "frame":
                name, shape, threshold, battle_only, captured_at = args
                if memory is None or memory.name != name:
                    if memory is not None:
                        memory.close()
                    memory = SharedMemory(name=name)
                frame = np.ndarray(shape, np.uint8, buffer=memory.buf)
                objects, mask = model.analyze(frame, threshold, battle_only=battle_only, captured_at=captured_at)
                if mask is None:
                    payload = None
                elif mask is previous_mask:
                    payload = ()
                elif mask.nbytes <= MASK_BYTES:
                    target = np.ndarray(mask.shape, np.uint8, buffer=memory.buf, offset=frame.nbytes)
                    np.copyto(target, mask)
                    del target
                    payload = mask.shape
                else:
                    payload = mask
                result = objects, payload, model.terrain_reused
                previous_mask = mask
                del frame
            elif command == "prepare":
                model.prepare_battle()
                result = None
            elif command == "release":
                model.release_battle_cache()
                previous_mask = mask = None
                if memory is not None:
                    memory.close()
                    memory = None
                result = None
            else:
                raise ValueError("Unknown inference request")
            channel.send((True, (result, getattr(model, "terrain_model", None))))
    except (BrokenPipeError, EOFError):
        pass
    except Exception as error:
        channel.send((False, str(error) or type(error).__name__))
    finally:
        channel.close()
        if memory is not None:
            memory.close()
        if model is not None:
            model.close()


class GpuWorker:
    def __init__(self, backend, options, *, runtime_dir=None):
        context = multiprocessing.get_context("spawn")
        self.channel, child = context.Pipe()
        if backend == "cuda" and runtime_dir is None:
            runtime_dir = cuda_package()
        self.process = context.Process(target=_serve, args=(child, backend, options, runtime_dir), daemon=True)
        self.memory = None
        self.mask = None
        self.previous = None
        self.provider = PROVIDERS[backend]
        self.terrain_model = None
        try:
            self.process.start()
        finally:
            child.close()
        try:
            self._receive()
        except BaseException:
            self.close()
            raise

    def _receive(self):
        if not self.channel.poll(45):
            raise RuntimeError("The GPU worker timed out")
        try:
            ok, result = self.channel.recv()
        except (OSError, EOFError) as error:
            raise RuntimeError("The GPU worker exited unexpectedly") from error
        if not ok:
            raise RuntimeError(result)
        return result

    def _request(self, command, *args):
        try:
            self.channel.send((command, args))
        except OSError as error:
            raise RuntimeError("The GPU worker is unavailable") from error
        result, self.terrain_model = self._receive()
        return result

    def analyze(self, frame, threshold=0.7, *, battle_only=False, captured_at=None):
        if frame.dtype != np.uint8 or frame.ndim != 3 or frame.shape[2] != 3:
            raise ValueError("Expected a BGR frame")
        size = frame.nbytes + MASK_BYTES
        if self.memory is None or self.memory.size < size:
            self._release_memory()
            self.memory = SharedMemory(create=True, size=size)
        shared = np.ndarray(frame.shape, np.uint8, buffer=self.memory.buf)
        key = frame.shape, threshold, battle_only
        if self.previous is not None and key == self.previous[0] and same_canvas(shared, frame):
            return list(self.previous[1]), self.mask
        self.previous = None
        np.copyto(shared, frame)
        objects, result, reused = self._request("frame", self.memory.name, frame.shape, threshold, battle_only, captured_at)
        if isinstance(result, tuple):
            if result:
                self.mask = np.ndarray(result, np.uint8, buffer=self.memory.buf, offset=frame.nbytes).copy()
        else:
            self.mask = result
        if self.mask is not None:
            self.mask.flags.writeable = False
        if not reused:
            self.previous = key, tuple(objects)
        return objects, self.mask

    def prepare_battle(self):
        self._request("prepare")

    def release_battle_cache(self):
        self._request("release")
        self.mask = None
        self._release_memory()

    def unload_battle_models(self):
        pass

    def _release_memory(self):
        self.previous = None
        if self.memory is not None:
            self.memory.close()
            self.memory.unlink()
            self.memory = None

    def close(self):
        if self.channel.closed:
            return
        self.channel.close()
        self.process.join(0.5)
        if self.process.is_alive():
            self.process.terminate()
            self.process.join()
        self.process.close()
        self.mask = None
        self._release_memory()
