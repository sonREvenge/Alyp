import ctypes
import os
import subprocess
import sys
from functools import lru_cache
from pathlib import Path


PROVIDERS = {
    "cuda": "CUDAExecutionProvider",
    "dml": "DmlExecutionProvider",
    "migraphx": "MIGraphXExecutionProvider",
    "rocm": "ROCMExecutionProvider",
    "coreml": "CoreMLExecutionProvider",
    "cpu": "CPUExecutionProvider",
}


def has_cuda_device():
    try:
        driver = ctypes.WinDLL("nvcuda.dll", winmode=0x800)
        count = ctypes.c_int()
        return driver.cuInit(0) == 0 and driver.cuDeviceGetCount(ctypes.byref(count)) == 0 and count.value > 0
    except (OSError, AttributeError):
        return False


def cuda_package():
    return Path(sys._MEIPASS) / "cuda-runtime"


def probe_cuda(cpu=False):
    if cpu:
        from contextlib import closing

        import numpy as np
        from .gpu_worker import GpuWorker

        with closing(GpuWorker("cpu", {"defer_battle": True}, runtime_dir=cuda_package())) as model:
            model.analyze(np.zeros((384, 640, 3), dtype=np.uint8), battle_only=True)
        return 0
    sys.path.insert(0, str(cuda_package()))
    import numpy as np
    import onnxruntime as runtime

    from .resources import asset_folder

    if not Path(runtime.__file__).resolve().is_relative_to(cuda_package().resolve()):
        return 1
    if PROVIDERS["cuda"] not in runtime.get_available_providers():
        return 1
    provider = PROVIDERS["cuda"]
    options = runtime.SessionOptions()
    options.intra_op_num_threads = 1
    session = runtime.InferenceSession(str(asset_folder() / "models/entities.onnx"), options, providers=[provider])
    if provider not in session.get_providers():
        return 1
    session.disable_fallback()
    model_input = session.get_inputs()[0]
    session.run(None, {model_input.name: np.zeros(model_input.shape, dtype=np.float32)})
    return 0


def bundled_cuda():
    return os.name == "nt" and getattr(sys, "frozen", False) and cuda_package().is_dir()


@lru_cache(maxsize=1)
def cuda_available():
    if not bundled_cuda() or not has_cuda_device():
        return False
    try:
        result = subprocess.run(
            [sys.executable, "_probe-cuda"], timeout=45, creationflags=subprocess.CREATE_NO_WINDOW,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def available_providers():
    import onnxruntime as runtime

    installed = runtime.get_available_providers()
    if PROVIDERS["cuda"] not in installed and cuda_available():
        return [PROVIDERS["cuda"], *installed]
    return installed
