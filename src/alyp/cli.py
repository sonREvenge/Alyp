import argparse
import json
import os
import platform
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from time import perf_counter

from . import __version__
from .adb import connect, discover_devices
from .resources import configure_opencv
from .settings import load


def main(argv=None):
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    parser = argparse.ArgumentParser(prog="alyp")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("desktop-service", help=argparse.SUPPRESS)
    sub.add_parser("devices", help="List connected devices")
    remote = sub.add_parser(
        "connect", help="Connect to an emulator or Android device by ADB address"
    )
    remote.add_argument("address")
    calibrator = sub.add_parser(
        "calibrate", help="Calibrate controls using a screenshot"
    )
    source = calibrator.add_mutually_exclusive_group()
    source.add_argument("--image", type=Path)
    source.add_argument("--device")
    calibrator.add_argument("--config", type=Path)
    calibrator.add_argument("--output", required=True, type=Path)
    sub.add_parser("history", help="Show recent matches")
    doctor = sub.add_parser("doctor", help="Check models and capture support")
    doctor.add_argument("--device")
    doctor.add_argument("--config", type=Path)
    gui = sub.add_parser("desktop", help="Open the desktop app")
    gui.add_argument("--config", type=Path)
    live = sub.add_parser("run", help="Run an Android session")
    live.add_argument("--device")
    live.add_argument("--config", type=Path)
    confirm = sub.add_parser(
        "confirm", help="Confirm a manually selected brawler in the lobby"
    )
    confirm.add_argument("brawler")
    confirm.add_argument("--device")
    for name in ("discord", "telegram"):
        service = sub.add_parser(name)
        service.add_argument("--device")
        service.add_argument("--config", type=Path)
    offline = sub.add_parser(
        "replay", help="Analyze an image, video or diagnostic recording"
    )
    offline.add_argument("source", type=Path)
    offline.add_argument("--output", type=Path)
    offline.add_argument("--config", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.command in ("doctor", "replay"):
            cv2 = configure_opencv()
        if args.command == "devices":
            for serial, state in discover_devices().items():
                print(serial, state, sep="\t")
        elif args.command == "connect":
            print(connect(args.address))
        elif args.command == "calibrate":
            from tempfile import TemporaryDirectory

            from .desktop import desktop

            if args.image:
                return desktop(args.config, args.image, args.output)
            configure_opencv()

            from .android import INITIAL_CAPTURE_TIMEOUT, Device

            with TemporaryDirectory() as folder:
                image = Path(folder) / "capture.png"
                image.write_bytes(Device(args.device).screenshot(encoded=True, timeout=INITIAL_CAPTURE_TIMEOUT))
                return desktop(args.config, image, args.output)
        elif args.command == "desktop-service":
            from .desktop_service import serve

            serve()
        elif args.command == "history":
            from .history import history_db
            from .history_queries import MATCH_TIME_SQL

            with closing(history_db()) as db:
                for row in db.execute(
                    "SELECT ended,brawler,outcome,round(seconds),mode FROM matches "
                    f"ORDER BY {MATCH_TIME_SQL} DESC,id DESC LIMIT 100"
                ):
                    print(*row, sep="\t")
        elif args.command == "doctor":
            from .android import INITIAL_CAPTURE_TIMEOUT, CaptureUnavailable, Device, Frames, Surface

            settings = load(args.config)
            info = {
                "version": __version__,
                "system": platform.system(),
                "arch": platform.machine(),
                "opencv": cv2.__version__,
                "opencv_threads": cv2.getNumThreads(),
            }
            if args.device:
                device = Device(args.device)
                frame = None
                if settings.capture != "video" or settings.capture_max_dimension:
                    try:
                        frame = device.screenshot(timeout=INITIAL_CAPTURE_TIMEOUT)
                        info["capture"] = "snapshot"
                    except (CaptureUnavailable, OSError, subprocess.SubprocessError) as error:
                        if settings.capture != "auto" or settings.capture_max_dimension:
                            raise
                        info["snapshot_error"] = str(error)
                if settings.capture != "snapshot":
                    shape = frame.shape if frame is not None else None
                    try:
                        with Frames(device, "video", shape, settings.capture_max_dimension, settings.capture_bitrate) as frames:
                            _, frame = frames.next(0)
                            info["capture"] = "video"
                    except (CaptureUnavailable, OSError, subprocess.SubprocessError) as error:
                        if "snapshot_error" in info:
                            raise ValueError(f"Android capture failed. PNG: {info['snapshot_error']}. H.264: {error}") from error
                        if settings.capture != "auto":
                            raise
                        info["video_error"] = str(error)
                info["device"] = args.device
                info["game_visible"] = device.game_visible(settings.package)
            else:
                import numpy as np

                frame = np.zeros((540, 960, 3), np.uint8)
            info["resolution"] = [frame.shape[1], frame.shape[0]]
            frame = Surface(frame.shape, settings.viewport).crop(frame)
            from .inference_runtime import available_providers
            from .vision import open_vision, ort

            started = perf_counter()
            with closing(open_vision(settings.provider, threads=settings.threads, low_memory_cpu=settings.low_memory_cpu,
                                     gpu_fp16=settings.gpu_fp16)) as vision:
                loaded = perf_counter()
                startup_provider = vision.provider
                objects, terrain = vision.analyze(frame, settings.confidence)
                analyzed = perf_counter()
            info.update(
                runtime=ort.__version__,
                providers=available_providers(),
                requested_provider=settings.provider,
                startup_provider=startup_provider,
                provider=vision.provider,
                model_load_ms=round((loaded - started) * 1000, 2),
                first_inference_ms=round((analyzed - loaded) * 1000, 2),
                terrain_model=vision.terrain_model,
                viewport_resolution=[frame.shape[1], frame.shape[0]],
                detections=len(objects),
                terrain=list(terrain.shape),
            )
            print(json.dumps(info, indent=2))
        elif args.command == "replay":
            from .replay import replay

            replay(args)
        elif args.command == "run":
            from .control import Controller

            control = Controller(load(args.config), args.device)
            try:
                control.start()
                previous = None
                while True:
                    status = control.status()
                    if previous != status["state"]:
                        print(status["state"], flush=True)
                        previous = status["state"]
                    if not status["active"]:
                        return int(status["failed"])
                    control.worker.join(0.2)
            finally:
                control.close()
        elif args.command == "confirm":
            from .control import Controller
            from .settings import Settings

            Controller(Settings(), args.device).confirm_named_selection(args.brawler)
            print("Brawler confirmed.")
        elif args.command in ("discord", "telegram"):
            from .control import Controller

            control = Controller(load(args.config), args.device)
            if args.command == "discord":
                from .discord_control import serve

                serve(control)
            else:
                from .telegram_control import serve

                serve(control)
        else:
            from .desktop import desktop

            return desktop(getattr(args, "config", None))
    except KeyboardInterrupt:
        return 130
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0
