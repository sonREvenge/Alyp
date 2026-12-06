import sysconfig
import os
from pathlib import Path
from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, collect_submodules

tools_dir = Path(SPECPATH)
ocr_data = collect_data_files(
    "rapidocr_onnxruntime",
    excludes=["models/ch_ppocr_mobile_v2.0_cls_infer.onnx"],
)
opencv_notices = collect_data_files("cv2", includes=["LICENSE.txt", "LICENSE-3RD-PARTY.txt"])
analysis = Analysis(
    [str(tools_dir / "entry.py")],
    binaries=[*collect_dynamic_libs("onnxruntime"), (str(Path(sysconfig.get_path("scripts")) / ("monty.exe" if os.name == "nt" else "monty")), ".")],
    datas=[*collect_data_files("alyp", subdir="assets"), *ocr_data, *opencv_notices],
    hiddenimports=["alyp._navigation", "alyp._vision_native", *collect_submodules("pydantic_monty")],
    excludes=[
        "tkinter",
        "_tkinter",
        "PIL.AvifImagePlugin",
        "PIL._avif",
        "PIL._imagingcms",
        "PIL._imagingft",
        "PIL._imagingtk",
        "PIL._webp",
    ],
)

def required(entry):
    path = Path(entry[0])
    return not (
        path.match("opencv_videoio_ffmpeg*.dll")
        or path.match("onnxruntime/capi/onnxruntime.dll")
    )

archive = PYZ(analysis.pure)
exe = EXE(archive, analysis.scripts, [], exclude_binaries=True, name="alyp-engine", console=True)
bundle = COLLECT(exe, list(filter(required, analysis.binaries)), list(filter(required, analysis.datas)), name="Alyp")
