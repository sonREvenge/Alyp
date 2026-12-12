import os
import shutil
import subprocess
import sys
import sysconfig
import tarfile
from hashlib import file_digest, sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen


SOURCE = (
    "https://files.pythonhosted.org/packages/ed/e8/"
    "c2959c0f969ea4ae96b55ad10c108c0410de4e8b3550d9941a4cfdd52703/"
    "opencv_python-4.14.0.94.tar.gz"
)
SOURCE_SHA256 = "afadc76a38a07713a4c2b4702da917cf0ed489be57e2a40a34e670189731de7d"
SCIKIT_BUILD = "scikit-build==0.19.1"
CMAKE_ARGS = (
    "-DBUILD_LIST=core,imgproc,imgcodecs,python3 "
    "-DWITH_FFMPEG=OFF -DWITH_OPENEXR=OFF -DWITH_JASPER=OFF"
)
PYTHON_TAG = f"cp{sys.version_info.major}{sys.version_info.minor}"
WHEEL = f"opencv_python-4.14.0.94-{PYTHON_TAG}-{PYTHON_TAG}-win_amd64.whl"
REQUIRED_PACKAGE_FILE = 'if not found and "gapi" not in relpath_re:'
OPTIONAL_PACKAGE_FILES = ("gapi", "opencv_videoio_ffmpeg", "py.typed", "haarcascades", "/typing/")


def prepare_source(work):
    archive = work / "opencv.tar.gz"
    with urlopen(SOURCE, timeout=30) as response, archive.open("wb") as target:
        shutil.copyfileobj(response, target)
    with archive.open("rb") as stream:
        if file_digest(stream, "sha256").hexdigest() != SOURCE_SHA256:
            raise ValueError("Unexpected OpenCV source checksum")
    with tarfile.open(archive) as source:
        source.extractall(work, filter="data")
    setup, = work.glob("opencv_python-*/setup.py")
    project = setup.with_name("pyproject.toml")
    dependencies = project.read_text(encoding="utf-8")
    project.write_text(dependencies.replace("scikit-build>=0.14.0", SCIKIT_BUILD), encoding="utf-8")
    script = setup.read_text(encoding="utf-8")
    if script.count(REQUIRED_PACKAGE_FILE) != 1:
        raise ValueError("Unexpected OpenCV package layout")
    condition = f"if not found and not any(name in relpath_re for name in {OPTIONAL_PACKAGE_FILES!r}):"
    setup.write_text(script.replace(REQUIRED_PACKAGE_FILE, condition), encoding="utf-8")
    return setup.parent


def cache_directory():
    pip = [sys.executable, "-m", "pip"]
    result = subprocess.run([*pip, "cache", "dir"], capture_output=True, text=True)
    if result.returncode:
        return None
    config = "\n".join((
        SOURCE_SHA256, SCIKIT_BUILD, CMAKE_ARGS, *OPTIONAL_PACKAGE_FILES,
        sys.implementation.cache_tag, sysconfig.get_platform(),
    ))
    return Path(result.stdout.strip()) / "alyp-opencv" / sha256(config.encode()).hexdigest()[:24]


def prepare_wheel(destination):
    cache = cache_directory() or destination
    cache.mkdir(parents=True, exist_ok=True)
    cached = cache / WHEEL
    if not cached.is_file():
        env = dict(
            os.environ, CMAKE_ARGS=CMAKE_ARGS, CI_BUILD="0",
            ENABLE_CONTRIB="0", ENABLE_HEADLESS="0", ENABLE_ROLLING="0",
        )
        env.setdefault("CMAKE_BUILD_PARALLEL_LEVEL", str(min(6, max(1, (os.cpu_count() or 2) // 2))))
        with TemporaryDirectory(prefix="build-", dir=cache) as work:
            source = prepare_source(Path(work))
            subprocess.run(
                [sys.executable, "-m", "pip", "wheel", "--no-deps", "--no-cache-dir", "--wheel-dir", work, str(source)],
                env=env,
                check=True,
            )
            (Path(work) / WHEEL).replace(cached)
    destination.mkdir(parents=True, exist_ok=True)
    if cache != destination:
        shutil.copyfile(cached, destination / WHEEL)


if __name__ == "__main__":
    prepare_wheel(Path(sys.argv[1]))
