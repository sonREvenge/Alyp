import hashlib
import json
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from statistics import median
from threading import Lock
from time import perf_counter_ns
from weakref import ref

import cv2
import numpy as np

from .inference_runtime import PROVIDERS, bundled_cuda, has_cuda_device

import onnxruntime as ort
from onnxruntime.capi import onnxruntime_pybind11_state as ort_errors

from ._vision_native import decode_pose, project_terrain, same_canvas, scene_within_limits, terrain_mask, write_rgb_tensor
from .images import stable_pixels
from .resources import asset_folder, available_cpu_count
from .settings import Settings


TERRAIN_REUSE = {
    "CPUExecutionProvider": (0.18, 6, 72),
    "DmlExecutionProvider": (0.21, 3, 48),
    "CUDAExecutionProvider": (0.16, 3, 48),
}
PROVIDER_ERRORS = (ort_errors.Fail, ort_errors.RuntimeException, ort_errors.EPFail)
MODEL_ERRORS = (*PROVIDER_ERRORS, ort_errors.InvalidArgument, ort_errors.InvalidGraph,
                ort_errors.InvalidProtobuf, ort_errors.NoModel, ort_errors.NoSuchFile, ort_errors.NotImplemented)


@dataclass(frozen=True, slots=True)
class Detection:
    label: str
    score: float
    point: tuple[float, float]
    box: tuple[float, float, float, float]


@dataclass(frozen=True, slots=True)
class Transform:
    left: int
    top: int
    width: int
    height: int


def letterbox(frame, size):
    width, height = size
    h, w = frame.shape[:2]
    scale = min(width / w, height / h)
    sw, sh = max(1, round(w * scale)), max(1, round(h * scale))
    left, top = (width - sw) // 2, (height - sh) // 2
    if (sw, sh) == (width, height):
        canvas = frame if (w, h) == size and stable_pixels(frame) else cv2.resize(frame, size)
    else:
        canvas = np.empty((height, width, 3), dtype=np.uint8)
        if sw < width:
            canvas[:, :left] = 114
            canvas[:, left + sw:] = 114
        if sh < height:
            canvas[:top] = 114
            canvas[top + sh:] = 114
        cv2.resize(frame, (sw, sh), dst=canvas[top : top + sh, left : left + sw])
    return canvas, Transform(left, top, sw, sh)


def prepare(frame, size):
    canvas, transform = letterbox(frame, size)
    tensor = np.empty((1, 3, *canvas.shape[:2]), np.float32)
    write_rgb_tensor(canvas, tensor)
    return tensor, transform


def decode(output, labels, transform, threshold):
    viewport = transform.left, transform.top, transform.width, transform.height
    return [
        Detection(labels[cls], score, point, box)
        for cls, score, point, box in decode_pose(output, len(labels), threshold, viewport)
    ]


def terrain_interface(session, masked):
    inputs = session.get_inputs()
    if len(inputs) != 1:
        return False
    model_input = inputs[0]
    shape = model_input.shape
    if model_input.type != "tensor(float)" or len(shape) != 4 or shape[:2] != [1, 3]:
        return False
    if any(type(dimension) is not int or dimension <= 0 for dimension in shape[2:]):
        return False
    output_shape = [1, *shape[2:]]
    outputs = {node.name: (node.type, node.shape) for node in session.get_outputs()}
    if masked:
        return outputs == {"mask": ("tensor(uint8)", output_shape)}
    if "logits" in outputs:
        return shape[2:] == [480, 832] and outputs == {"logits": ("tensor(float)", [1, 14, 60, 104])}
    return outputs.get("class_ids") == ("tensor(uint8)", output_shape) and outputs.get(
        "confidence"
    ) == ("tensor(float)", output_shape)


def packed_interface(session, classes, source):
    inputs, outputs = session.get_inputs(), session.get_outputs()
    if len(inputs) != 1 or len(outputs) != 1 or inputs[0].type != "tensor(uint8)":
        return False
    shape = inputs[0].shape
    if len(shape) != 4 or shape[0] != 1 or shape[3] != 3 or not all(type(n) is int and n > 0 for n in shape[1:3]):
        return False
    if source is not None:
        expected = session.get_modelmeta().custom_metadata_map.get("alyp.source_sha256")
        try:
            with source.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                    return False
        except OSError:
            return False
    output = outputs[0]
    if classes is None:
        return output.name == "mask" and output.type == "tensor(uint8)" and output.shape == shape[:3]
    return output.type == "tensor(float)" and len(output.shape) == 3 and output.shape[:2] == [1, 7 + len(classes)]


class Vision:
    _last_frame = None

    def __init__(
        self, provider="auto", folder=None, threads=4, *, low_memory_cpu=False, defer_battle=False, gpu_fp16=False
    ):
        self.threads = min(threads, available_cpu_count())
        self.low_memory_cpu = low_memory_cpu
        self.defer_battle = defer_battle
        self.gpu_fp16 = gpu_fp16
        bundled = asset_folder() / "models"
        folder = Path(folder) if folder else bundled
        self.custom_models = folder.resolve() != bundled.resolve()
        available = ort.get_available_providers()
        selected = (
            [p for p in PROVIDERS.values() if p in available]
            if provider == "auto"
            else [PROVIDERS[provider]]
        )
        if not selected or selected[0] not in available:
            raise ValueError(f"{provider.upper()} is unavailable. Select Automatic in Settings under Performance.")
        self.labels = {}
        self.folder, self.automatic = folder, provider == "auto"
        self.allow_packed = True
        for name in ("entities", "objectives"):
            classes = json.loads((folder / f"{name}.json").read_text())["classes"]
            self.labels[name] = [classes[str(i)] for i in range(len(classes))]
        for candidate in selected:
            try:
                self._open(candidate)
                break
            except Exception:
                if candidate == selected[-1]:
                    raise

    def _session_options(self, provider, threads):
        options = ort.SessionOptions()
        if provider == "CPUExecutionProvider" and self.low_memory_cpu:
            options.enable_cpu_mem_arena = False
        directml = provider == "DmlExecutionProvider"
        options.intra_op_num_threads = 1 if directml else threads
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        if directml or (provider == "CPUExecutionProvider" and not self.low_memory_cpu):
            options.enable_mem_pattern = False
        return options

    def _open(self, provider):
        self.pose_files = {}
        self.graph_models = set()
        self.graph_inputs = {}
        self.graph_bindings = {}
        self.packed_models = set()
        self.options = self._session_options(provider, self.threads)
        self.pose_options = {}
        self.pose_worker = None
        if provider == "CPUExecutionProvider" and self.threads >= 4:
            objective_threads = self.threads // 2
            self.pose_options = {
                "entities": self._session_options(provider, self.threads - objective_threads),
                "objectives": self._session_options(provider, objective_threads),
            }
        names = ("entities",)
        if not self.defer_battle:
            names += ("objectives", "terrain")
        self.sessions = {
            name: self._open_model(name, provider, self.pose_options.get(name, self.options))
            for name in names
        }
        self.provider = provider
        self.cache = {}
        self._last_frame = None
        self.terrain_sample = None
        self.input_buffer = None
        self.cuda_input = None
        self.share_cuda_input = provider == "CUDAExecutionProvider"

    def _open_model(self, name, provider, options):
        self.packed_models.discard(name)
        variants = []
        fp16 = (provider in (PROVIDERS["cuda"], PROVIDERS["dml"]) and self.gpu_fp16
                and not self.custom_models and name != "terrain" and (self.folder / f"{name}_fp16.onnx").is_file())
        if provider == "DmlExecutionProvider" and self.allow_packed:
            variants.append((f"{name}_fp16_bgr.onnx" if fp16 else f"{name}_bgr.onnx", True))
        if name == "terrain":
            if provider == "CPUExecutionProvider":
                variants.append(("terrain_cpu.onnx", False))
            elif provider in ("DmlExecutionProvider", "CUDAExecutionProvider"):
                variants.append(("terrain_dml.onnx", False))
        for filename, packed in variants:
            path = self.folder / filename
            if not path.is_file():
                continue
            try:
                session = ort.InferenceSession(str(path), options, providers=[provider])
                if provider in session.get_providers():
                    source = self.folder / f"{name}.onnx" if packed and self.custom_models else None
                    if packed and packed_interface(session, self.labels.get(name), source):
                        self.packed_models.add(name)
                        break
                    if not packed and terrain_interface(session, filename == "terrain_dml.onnx"):
                        break
            except MODEL_ERRORS:
                pass
            session = None
        else:
            filename = f"{name}_fp16.onnx" if fp16 else f"{name}.onnx"
            path = str(self.folder / filename)
            if provider == PROVIDERS["cuda"] and name != "terrain" and not self.custom_models:
                try:
                    session = ort.InferenceSession(path, options, providers=[(provider, {"enable_cuda_graph": "1"})])
                    if provider not in session.get_providers():
                        raise ort_errors.EPFail("CUDA graph initialization failed")
                    self.graph_models.add(name)
                except MODEL_ERRORS:
                    session = None
            else:
                session = None
            if session is None:
                try:
                    session = ort.InferenceSession(path, options, providers=[provider])
                except MODEL_ERRORS:
                    if not fp16:
                        raise
                    filename = f"{name}.onnx"
                    session = ort.InferenceSession(str(self.folder / filename), options, providers=[provider])
        if name != "terrain":
            self.pose_files[name] = filename
        if name == "terrain":
            self.terrain_model = filename
            self.project_terrain = filename == "terrain_cpu.onnx" and session.get_outputs()[0].name == "logits"
        if provider not in session.get_providers():
            raise ort_errors.EPFail(f"Could not initialize {provider}")
        session.disable_fallback()
        model_input = session.get_inputs()[0]
        spatial = model_input.shape[1:3] if name in self.packed_models else model_input.shape[2:]
        return session, model_input.name, tuple(reversed(spatial))

    def prepare_battle(self):
        try:
            self._load_battle_models()
        except PROVIDER_ERRORS:
            if not self.automatic or self.provider == "CPUExecutionProvider":
                raise
        else:
            return
        self._switch_to_cpu()
        self._load_battle_models()

    def _load_battle_models(self):
        if "terrain" not in self.sessions:
            self.sessions.update({
                name: self._open_model(name, self.provider, self.pose_options.get(name, self.options))
                for name in ("objectives", "terrain")
            })

    def analyze(self, frame, threshold=Settings.confidence, *, battle_only=False, captured_at=None):
        if not self.sessions:
            self._open("CPUExecutionProvider")
        try:
            try:
                return self._infer(frame, threshold, battle_only, captured_at)
            except MODEL_ERRORS:
                used_half = any("_fp16" in path for path in getattr(self, "pose_files", {}).values())
                if not self.packed_models and not used_half:
                    raise
            if used_half:
                self.gpu_fp16 = False
            self.allow_packed = False
            self.sessions.clear()
            self._open(self.provider)
            return self._infer(frame, threshold, battle_only, captured_at)
        except PROVIDER_ERRORS:
            if not self.automatic or self.provider == "CPUExecutionProvider":
                raise
        self._switch_to_cpu()
        return self._infer(frame, threshold, battle_only, captured_at)

    def _switch_to_cpu(self):
        self.sessions.clear()
        self.cache.clear()
        self.terrain_sample = None
        self.input_buffer = None
        self.cuda_input = None
        self._open("CPUExecutionProvider")

    def release_battle_cache(self):
        self._last_frame = None
        if self.pose_worker is not None:
            self.pose_worker.shutdown()
            self.pose_worker = None
        self.cache.pop("objectives", None)
        if self.cache.pop("terrain", None) is not None:
            self.input_buffer = None
        self.terrain_sample = None
        self.cuda_input = None

    def unload_battle_models(self):
        if self.provider == "CPUExecutionProvider":
            self.release_battle_cache()
            self.sessions.pop("objectives", None)
            self.sessions.pop("terrain", None)

    def close(self):
        self.release_battle_cache()
        self.cache.clear()
        self.input_buffer = None
        self.graph_bindings.clear()
        self.graph_inputs.clear()
        self.sessions.clear()

    def _input_tensor(self, canvas):
        height, width = canvas.shape[:2]
        size = 3 * width * height
        if self.input_buffer is None or self.input_buffer.size < size:
            self.input_buffer = np.empty(size, dtype=np.float32)
        blob = self.input_buffer[:size].reshape(1, 3, height, width)
        write_rgb_tensor(canvas, blob)
        return blob

    def _infer(self, frame, threshold, battle_only, captured_at):
        self.terrain_reused = False
        readonly = stable_pixels(frame)
        if readonly and self._last_frame is not None and self.cache:
            source, confidence, mode, detections, mask = self._last_frame
            previous = source()
            if (previous is not None and confidence == threshold and mode == battle_only and stable_pixels(previous)
                    and (previous is frame or same_canvas(previous, frame))):
                self._last_frame = ref(frame), threshold, mode, detections, mask
                return list(detections), mask
        self._last_frame = None
        prepared = {}
        tensor = tensor_size = device_tensor = None
        compared = {}
        objects = []
        terrain_reuse = TERRAIN_REUSE.get(self.provider) if battle_only and captured_at is not None else None
        for name in ("entities", "objectives", "terrain"):
            if name == "objectives" and name not in self.sessions:
                self._load_battle_models()
            session, input_name, size = self.sessions[name]
            if size != tensor_size:
                tensor = device_tensor = None
                tensor_size = size
            if name == "terrain" and terrain_reuse is not None:
                max_age, mean_limit, peak_limit = terrain_reuse
                entity_canvas, view = prepared[self.sessions["entities"][2]]
                sample_source = frame
                if view.width < frame.shape[1]:
                    sample_source = entity_canvas[view.top:view.top + view.height, view.left:view.left + view.width]
                sample = cv2.resize(sample_source, (32, 18), interpolation=cv2.INTER_AREA)
                if self.terrain_sample is not None and name in self.cache:
                    stamp, shape, previous_sample = self.terrain_sample
                    if (
                        frame.shape == shape and 0 <= captured_at - stamp < max_age
                        and scene_within_limits(sample, previous_sample, mean_limit, peak_limit)
                    ):
                        self.terrain_reused = True
                        return objects, self.cache[name][3]
                self.terrain_sample = captured_at, frame.shape, sample
            elif name == "terrain":
                self.terrain_sample = None
            if size not in prepared:
                prepared[size] = letterbox(frame, size)
            canvas, transform = prepared[size]
            previous = self.cache.get(name)
            result_threshold = None if name == "terrain" else threshold
            same_input = False
            if previous and previous[1] == transform and previous[2] == result_threshold:
                cached_canvas = previous[0]
                key = size, id(cached_canvas)
                if key not in compared:
                    compared[key] = cached_canvas is canvas or same_canvas(cached_canvas, canvas)
                same_input = compared[key]
            if same_input:
                result = previous[3]
            else:
                objective = self.sessions.get("objectives")
                paired = (
                    name == "entities" and objective is not None and objective[2] == size
                    and (not battle_only or previous and any(obj.label == "player" for obj in previous[3]))
                )
                packed = self.provider == "DmlExecutionProvider" and name in self.packed_models
                if not packed and tensor is None:
                    tensor = self._input_tensor(canvas)
                needs_graph_input = self.provider == PROVIDERS["cuda"] and (
                    name in self.graph_models or paired and "objectives" in self.graph_models
                )
                if needs_graph_input and device_tensor is None:
                    try:
                        if size not in self.graph_inputs:
                            self.graph_inputs[size] = ort.OrtValue.ortvalue_from_numpy(tensor, "cuda", 0)
                        else:
                            self.graph_inputs[size].update_inplace(tensor)
                        device_tensor = self.graph_inputs[size]
                    except (RuntimeError, *MODEL_ERRORS):
                        if name in self.graph_models:
                            session = self._eager_pose(name)
                if paired and device_tensor is None and self.provider == "CUDAExecutionProvider" and self.share_cuda_input:
                    device_tensor = self._cuda_pose_input(tensor)
                if paired and battle_only and self.pose_options:
                    result, detections = self._pose_pair(
                        session, input_name, objective, tensor, transform, threshold
                    )
                    if detections is not None:
                        self.cache["objectives"] = canvas, transform, threshold, detections
                else:
                    model_input = device_tensor if device_tensor is not None and name != "terrain" else tensor
                    if packed:
                        model_input = canvas[None]
                    result = self._model(name, session, input_name, model_input, transform, threshold)
                self.cache[name] = canvas, transform, result_threshold, result
            if name == "terrain":
                terrain = result
            else:
                objects.extend(result)
                if (
                    name == "entities"
                    and battle_only
                    and not any(o.label == "player" for o in objects)
                ):
                    self.terrain_sample = None
                    if readonly:
                        self._last_frame = ref(frame), threshold, battle_only, tuple(objects), None
                    return objects, None
        if readonly:
            self._last_frame = ref(frame), threshold, battle_only, tuple(objects), terrain
        return objects, terrain

    def _cuda_pose_input(self, tensor):
        try:
            if self.cuda_input is None:
                self.cuda_input = ort.OrtValue.ortvalue_from_numpy(tensor, "cuda", 0)
            else:
                self.cuda_input.update_inplace(tensor)
            return self.cuda_input
        except (RuntimeError, *PROVIDER_ERRORS):
            self.cuda_input = None
            self.share_cuda_input = False
            return None

    def _pose_pair(self, session, input_name, objective, tensor, transform, threshold):
        if self.pose_worker is None:
            self.pose_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="alyp-objectives")
        pending = self.pose_worker.submit(
            self._model, "objectives", objective[0], objective[1], tensor, transform, threshold
        )
        try:
            entities = self._model("entities", session, input_name, tensor, transform, threshold)
            objectives = pending.result() if any(obj.label == "player" for obj in entities) else None
            return entities, objectives
        finally:
            if not pending.done() and not pending.cancel():
                wait((pending,))

    def _eager_pose(self, name):
        self.graph_models.discard(name)
        self.graph_bindings.pop(name, None)
        _, input_name, size = self.sessions[name]
        session = ort.InferenceSession(str(self.folder / self.pose_files[name]), self.options, providers=[self.provider])
        if self.provider not in session.get_providers():
            raise ort_errors.EPFail("CUDA inference is unavailable")
        session.disable_fallback()
        self.sessions[name] = session, input_name, size
        return session

    def _graph_output(self, name, session, input_name, tensor):
        if name not in self.graph_bindings:
            output = session.get_outputs()[0]
            buffer = ort.OrtValue.ortvalue_from_shape_and_type(output.shape, np.float32, "cuda", 0)
            binding = session.io_binding()
            binding.bind_ortvalue_input(input_name, tensor)
            binding.bind_ortvalue_output(output.name, buffer)
            self.graph_bindings[name] = binding, buffer, tensor
        binding, buffer, bound_input = self.graph_bindings[name]
        if bound_input is not tensor:
            raise RuntimeError("CUDA graph input allocation changed")
        session.run_with_iobinding(binding)
        return buffer.numpy()

    def _model(self, name, session, input_name, tensor, transform, threshold):
        if name != "terrain":
            if self.provider == PROVIDERS["cuda"] and name in self.graph_models:
                try:
                    raw = self._graph_output(name, session, input_name, tensor)
                except (RuntimeError, ValueError, *MODEL_ERRORS):
                    session = self._eager_pose(name)
                else:
                    return decode(raw, self.labels[name], transform, threshold)
            if isinstance(tensor, ort.OrtValue):
                (output,) = session.run_with_ort_values(None, {input_name: tensor})
                raw = output.numpy()
            else:
                (raw,) = session.run(None, {input_name: tensor})
            return decode(raw, self.labels[name], transform, threshold)
        region = np.s_[
            0,
            transform.top : transform.top + transform.height,
            transform.left : transform.left + transform.width,
        ]
        if self.terrain_model in ("terrain_dml.onnx", "terrain_bgr.onnx"):
            (mask,) = session.run(["mask"], {input_name: tensor})
            terrain = mask[region]
        elif self.project_terrain:
            (logits,) = session.run(["logits"], {input_name: tensor})
            terrain = project_terrain(logits)[region[1:]]
        else:
            ids, confidence = session.run(["class_ids", "confidence"], {input_name: tensor})
            terrain = terrain_mask(ids[region], confidence[region], 0.55)
        terrain.flags.writeable = False
        return terrain


_gpu_choice = {}
_gpu_lock = Lock()


def _measure_game_models(model):
    rng = np.random.default_rng(42)
    frames = [rng.integers(0, 256, (720, 1280, 3), dtype=np.uint8) for _ in range(2)]
    times = []
    for index in range(15):
        start = perf_counter_ns()
        model.analyze(frames[index % 2])
        if index >= 4:
            times.append(perf_counter_ns() - start)
    return median(times)


def _fastest_windows_gpu(options):
    from .gpu_worker import GpuWorker

    key = options["threads"], options["folder"], options["gpu_fp16"]
    with _gpu_lock:
        if key in _gpu_choice:
            return _gpu_choice[key], None
        dml_time = None
        try:
            with closing(Vision("dml", **options)) as directml:
                dml_time = _measure_game_models(directml)
        except (RuntimeError, ValueError, OSError, *MODEL_ERRORS):
            pass
        worker = None
        try:
            worker = GpuWorker("cuda", options)
            cuda_time = _measure_game_models(worker)
            if dml_time is None or cuda_time < dml_time:
                worker.release_battle_cache()
                _gpu_choice[key] = "cuda"
                return "cuda", worker
        except (RuntimeError, ValueError, OSError, *MODEL_ERRORS):
            pass
        if worker is not None:
            worker.close()
        choice = "dml" if dml_time is not None else "cpu"
        _gpu_choice[key] = choice
        return choice, None


class _AutomaticCuda:
    def __init__(self, worker, options):
        self.model = worker
        self.options = options

    @property
    def provider(self):
        return self.model.provider

    @property
    def terrain_model(self):
        return self.model.terrain_model

    def _run(self, method, *args, **kwargs):
        try:
            return getattr(self.model, method)(*args, **kwargs)
        except (RuntimeError, OSError):
            if self.provider != PROVIDERS["cuda"]:
                raise
        self.model.close()
        self.model = Vision("auto", **self.options)
        return getattr(self.model, method)(*args, **kwargs)

    def analyze(self, *args, **kwargs):
        return self._run("analyze", *args, **kwargs)

    def prepare_battle(self):
        self._run("prepare_battle")

    def release_battle_cache(self):
        self._run("release_battle_cache")

    def unload_battle_models(self):
        self.model.unload_battle_models()

    def close(self):
        self.model.close()


def open_vision(provider="auto", folder=None, threads=4, *, low_memory_cpu=False, defer_battle=False, gpu_fp16=False):
    options = dict(folder=folder, threads=threads, low_memory_cpu=low_memory_cpu, defer_battle=defer_battle,
                   gpu_fp16=gpu_fp16)
    if provider not in ("auto", "cuda") or not bundled_cuda() or not has_cuda_device():
        return Vision(provider, **options)
    from .gpu_worker import GpuWorker

    if provider == "cuda":
        return GpuWorker("cuda", options)
    best, worker = _fastest_windows_gpu(options)
    if best == "cpu":
        return Vision("cpu", **options)
    if best == "cuda":
        try:
            return _AutomaticCuda(worker or GpuWorker("cuda", options), options)
        except (RuntimeError, OSError):
            pass
    return Vision("auto", **options)
