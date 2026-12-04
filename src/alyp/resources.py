import os
from pathlib import Path


def asset_folder():
    package = Path(__file__).resolve().parent
    bundled = package / "assets"
    return bundled if bundled.is_dir() else package.parents[1] / "assets"


def available_cpu_count():
    process_count = getattr(os, "process_cpu_count", None)
    if process_count and (count := process_count()):
        return count
    affinity = getattr(os, "sched_getaffinity", None)
    if affinity:
        try:
            return len(affinity(0)) or 1
        except OSError:
            pass
    count = os.cpu_count() or 1
    if os.name == "nt":
        return windows_affinity_count(count)
    return count


def windows_affinity_count(count):
    from ctypes import POINTER, WinDLL, byref, c_size_t, sizeof
    from ctypes.wintypes import BOOL, HANDLE

    if count > 8 * sizeof(c_size_t):
        return count
    kernel = WinDLL("kernel32")
    kernel.GetCurrentProcess.restype = HANDLE
    affinity = kernel.GetProcessAffinityMask
    affinity.argtypes = (HANDLE, POINTER(c_size_t), POINTER(c_size_t))
    affinity.restype = BOOL
    allowed, system = c_size_t(), c_size_t()
    if affinity(kernel.GetCurrentProcess(), byref(allowed), byref(system)):
        return allowed.value.bit_count() or count
    return count
