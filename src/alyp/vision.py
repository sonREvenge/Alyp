import json
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

from .inference_runtime import PROVIDERS

import onnxruntime as ort
from onnxruntime.capi import onnxruntime_pybind11_state as ort_errors

from ._vision_native import decode_pose, same_canvas, scene_within_limits, terrain_mask, write_rgb_tensor
from .resources import asset_folder, available_cpu_count
from .settings import Settings


TERRAIN_REUSE = {
    "CPUExecutionProvider": (0.18, 6, 72),
    "DmlExecutionProvider": (0.21, 3, 48),
    "CUDAExecutionProvider": (0.16, 3, 48),
}
PROVIDER_ERRORS = (ort_errors.Fail, ort_errors.RuntimeException, ort_errors.EPFail)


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
        canvas = frame if (w, h) == size and not frame.flags.writeable else cv2.resize(frame, size)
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
    return outputs.get("class_ids") == ("tensor(uint8)", output_shape) and outputs.get(
        "confidence"
    ) == ("tensor(float)", output_shape)


def cached_coreml_session(model_path, options):
    import fcntl
    import hashlib
    import platform

    try:
        with model_path.open("rb") as model:
            digest = hashlib.file_digest(model, "sha256").hexdigest()
        runtime = f"{ort.__version__}-{platform.machine()}-{platform.mac_ver()[0]}"
        folder = Path.home() / "Library/Caches/Alyp/CoreML" / runtime / digest
        folder.mkdir(parents=True, exist_ok=True)
        with (folder / "compile.lock").open("a+b") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            provider = "CoreMLExecutionProvider"
            providers = [(provider, {"ModelCacheDirectory": str(folder)})]
            session = ort.InferenceSession(str(model_path), options, providers=providers)
            return session if provider in session.get_providers() else None
    except (OSError, RuntimeError, ort_errors.InvalidArgument, *PROVIDER_ERRORS):
        return None


class Vision:
    def __init__(
        self, provider="auto", folder=None, threads=4, *, low_memory_cpu=False, defer_battle=False
    ):
        self.threads = min(threads, available_cpu_count())
        self.low_memory_cpu = low_memory_cpu
        self.defer_battle = defer_battle
        folder = Path(folder) if folder else asset_folder() / "models"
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
        self.terrain_sample = None
        self.input_buffer = None
        self.cuda_input = None
        self.share_cuda_input = provider == "CUDAExecutionProvider"

    def _open_model(self, name, provider, options):
        model_path = self.folder / f"{name}.onnx"
        session = None
        if name == "terrain":
            variant, masked = {
                "CPUExecutionProvider": ("terrain_cpu.onnx", False),
                "DmlExecutionProvider": ("terrain_dml.onnx", True),
                "CUDAExecutionProvider": ("terrain_dml.onnx", True),
            }.get(provider, (None, False))
            optimized = self.folder / variant if variant else None
            if optimized is not None and optimized.is_file():
                try:
                    session = ort.InferenceSession(str(optimized), options, providers=[provider])
                    if provider in session.get_providers() and terrain_interface(session, masked):
                        model_path = optimized
                    else:
                        session = None
                except (
                    ort_errors.InvalidArgument,
                    ort_errors.InvalidGraph,
                    ort_errors.InvalidProtobuf,
                    ort_errors.Fail,
                    ort_errors.NoModel,
                    ort_errors.NoSuchFile,
                    ort_errors.NotImplemented,
                    ort_errors.EPFail,
                    ort_errors.RuntimeException,
                ):
                    session = None
        if provider == "CoreMLExecutionProvider" and self.folder == asset_folder() / "models":
            session = cached_coreml_session(model_path, options)
        if session is None:
            session = ort.InferenceSession(str(model_path), options, providers=[provider])
        if name == "terrain":
            self.terrain_model = model_path.name
        if provider not in session.get_providers():
            raise ort_errors.EPFail(f"Could not initialize {provider}")
        session.disable_fallback()
        model_input = session.get_inputs()[0]
        return session, model_input.name, tuple(model_input.shape[2:][::-1])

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

    def _input_tensor(self, canvas):
        height, width = canvas.shape[:2]
        size = 3 * width * height
        if self.input_buffer is None or self.input_buffer.size < size:
            self.input_buffer = np.empty(size, dtype=np.float32)
        blob = self.input_buffer[:size].reshape(1, 3, height, width)
        write_rgb_tensor(canvas, blob)
        return blob

    def _infer(self, frame, threshold, battle_only, captured_at):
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
                if tensor is None:
                    tensor = self._input_tensor(canvas)
                if paired and self.provider == "CUDAExecutionProvider" and self.share_cuda_input:
                    device_tensor = self._cuda_pose_input(tensor)
                if paired and battle_only and self.pose_options:
                    result, detections = self._pose_pair(
                        session, input_name, objective, tensor, transform, threshold
                    )
                    if detections is not None:
                        self.cache["objectives"] = canvas, transform, threshold, detections
                else:
                    model_input = device_tensor if device_tensor is not None and name != "terrain" else tensor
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
                    return objects, None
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

    def _model(self, name, session, input_name, tensor, transform, threshold):
        if name != "terrain":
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
        if self.terrain_model == "terrain_dml.onnx":
            (mask,) = session.run(["mask"], {input_name: tensor})
            terrain = mask[region]
        else:
            ids, confidence = session.run(["class_ids", "confidence"], {input_name: tensor})
            terrain = terrain_mask(ids[region], confidence[region], 0.55)
        terrain.flags.writeable = False
        return terrain
