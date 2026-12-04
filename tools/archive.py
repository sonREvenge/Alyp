import os
import stat
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile


def add_path(archive, path, dist):
    info = path.lstat()
    reparse_point = getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    if reparse_point or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
        raise ValueError(f"Unsupported path in the portable bundle: {path.relative_to(dist)}")
    archive.write(path, path.relative_to(dist))
    if not stat.S_ISDIR(info.st_mode):
        return
    for item in path.iterdir():
        if path == dist / "Alyp" and item.name.casefold() == "alyp-data":
            continue
        add_path(archive, item, dist)

root = Path(__file__).resolve().parents[1]
dist = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "dist"
target = Path(sys.argv[2]) if len(sys.argv) > 2 else dist / "Alyp-windows-x64.zip"
bundle = dist / "Alyp"
if target.parent.resolve().is_relative_to(bundle.resolve()):
    raise SystemExit("The ZIP output must be outside the portable bundle.")
target.parent.mkdir(parents=True, exist_ok=True)
with TemporaryDirectory(prefix="archive-", dir=target.parent) as temporary:
    package = Path(temporary) / "Alyp-windows-x64.zip"
    with ZipFile(package, "w", compression=ZIP_DEFLATED) as archive:
        add_path(archive, bundle, dist)
    with ZipFile(package) as archive:
        names = set(archive.namelist())
        for required in ("Alyp/Alyp.exe", "Alyp/alyp-engine.exe", "Alyp/alyp-ui.exe", "Alyp/resources/app.asar"):
            if required not in names or not archive.getinfo(required).file_size:
                raise SystemExit(f"Incomplete portable bundle: {required}")
        damaged = archive.testzip()
        if damaged is not None:
            raise SystemExit(f"ZIP verification failed: {damaged}")
    os.replace(package, target)
