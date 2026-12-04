import ctypes
import os
import subprocess
import sys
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
    sys.path.insert(0, str(cuda_package()))
    import numpy as np
    import onnxruntime as runtime

    from .resources import asset_folder

    if not Path(runtime.__file__).resolve().is_relative_to(cuda_package().resolve()):
        return 1
    if PROVIDERS["cuda"] not in runtime.get_available_providers():
        return 1
    provider = PROVIDERS["cpu" if cpu else "cuda"]
    options = runtime.SessionOptions()
    options.intra_op_num_threads = 1
    session = runtime.InferenceSession(str(asset_folder() / "models/entities.onnx"), options, providers=[provider])
    if provider not in session.get_providers():
        return 1
    session.disable_fallback()
    model_input = session.get_inputs()[0]
    session.run(None, {model_input.name: np.zeros(model_input.shape, dtype=np.float32)})
    return 0


def _select_runtime():
    if os.name == "nt" and getattr(sys, "frozen", False) and cuda_package().is_dir() and has_cuda_device():
        try:
            result = subprocess.run(
                [sys.executable, "_probe-cuda"], timeout=45, creationflags=subprocess.CREATE_NO_WINDOW,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except (OSError, subprocess.TimeoutExpired):
            return
        if result.returncode == 0:
            sys.path.insert(0, str(cuda_package()))


if sys.argv[1:2] != ["_probe-cuda"]:
    _select_runtime()
