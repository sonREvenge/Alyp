import os
import subprocess
import sys
from pathlib import Path


def desktop(config=None, image=None, output=None):
    if getattr(sys, "frozen", False):
        engine = Path(sys.executable)
        program = engine.parents[2] / "MacOS/Alyp" if sys.platform == "darwin" else engine.with_name("Alyp.exe")
        args = [str(program)]
    else:
        roots = (Path(__file__).resolve().parents[2], Path.cwd())
        project = next((p / "desktop" for p in roots if (p / "desktop/main.cjs").is_file()), None)
        if not project or not (project / "out/app.js").is_file():
            raise ValueError(
                "From the repository, run npm ci --prefix desktop and npm run build --prefix desktop."
            )
        distribution = project / "node_modules/electron/dist"
        program = distribution / ("electron.exe" if os.name == "nt" else "electron")
        if sys.platform == "darwin":
            program = distribution / "Electron.app/Contents/MacOS/Electron"
        if not program.is_file():
            raise ValueError("Run npm run setup --prefix desktop to install Electron.")
        args = [str(program), str(project)]
    args.append("desktop")
    for flag, value in (("--config", config), ("--image", image), ("--output", output)):
        if value:
            args.extend((flag, str(Path(value).resolve())))
    environment = os.environ.copy()
    environment.pop("ELECTRON_RUN_AS_NODE", None)
    if not getattr(sys, "frozen", False):
        environment["ALYP_PYTHON"] = sys.executable
    return subprocess.run(args, env=environment).returncode
