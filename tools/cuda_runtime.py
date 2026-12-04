import shutil
import sys
from hashlib import file_digest
from pathlib import Path
from zipfile import ZipFile


def install(wheel, destination):
    with wheel.open("rb") as stream:
        if file_digest(stream, "sha256").hexdigest() != "da5c1e327d8e119a831be2790e69f93cf6daab9145ed0aca7577f412a620f709":
            raise ValueError("Unexpected ONNX Runtime CUDA wheel. Expected 1.24.4 for Python 3.12 Windows x64.")
    package_files = {"__init__.py", "LICENSE", "Privacy.md", "ThirdPartyNotices.txt"}
    libraries = {"onnxruntime_pybind11_state.pyd", "onnxruntime_providers_shared.dll", "onnxruntime_providers_cuda.dll"}
    with ZipFile(wheel) as archive:
        for item in archive.infolist():
            path = Path(item.filename)
            if not (path.parent == Path("onnxruntime") and path.name in package_files or
                    path.parent == Path("onnxruntime/capi") and (path.suffix == ".py" or path.name in libraries)):
                continue
            target = destination / path
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as source, target.open("wb") as output:
                shutil.copyfileobj(source, output)


if __name__ == "__main__":
    install(Path(sys.argv[1]), Path(sys.argv[2]))
