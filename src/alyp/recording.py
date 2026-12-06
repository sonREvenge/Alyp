import json
import queue
import re
import stat
import struct
import threading
import time
from contextlib import contextmanager
from dataclasses import asdict
from datetime import datetime, timezone
from hashlib import sha256
from sys import float_info
from uuid import uuid4
from zipfile import ZIP_STORED, ZipFile

import cv2
import numpy as np

from .adb import Cancelled
from .history import recordings_dir
from .images import pixel_digest


MAX_ARCHIVE_ENTRIES = 200_000
FRAME_PNG_PARAMS = (
    cv2.IMWRITE_PNG_COMPRESSION, 1,
    cv2.IMWRITE_PNG_STRATEGY, cv2.IMWRITE_PNG_STRATEGY_RLE,
)
if hasattr(cv2, "IMWRITE_PNG_FILTER_PAETH"):
    FRAME_PNG_PARAMS += (cv2.IMWRITE_PNG_FILTER, cv2.IMWRITE_PNG_FILTER_PAETH)


class Recorder:
    def __init__(self, device, settings, folder=None):
        self.device, self.settings = device, settings
        self.folder = recordings_dir(folder)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
        self.name = f"trace-{stamp}-{uuid4().hex}.zip"
        self.limit = settings.record_limit_mb * 1024**2
        self.started = time.monotonic()
        self.next_frame = self.started
        self.queue = queue.Queue(maxsize=32)
        self.submit_lock = threading.Lock()
        self.frame_slots = threading.BoundedSemaphore(2)
        self.closing = threading.Event()
        self.worker = threading.Thread(target=self._write, daemon=True)
        self.error = None
        self.limit_kind = None
        self.frames_written = 0
        self.last_image = self.last_pixels = self.last_png = None
        self.saved = False
        self.dropped = 0
        self.skipped_frames = 0
        self.bytes = 0
        self.previous_observer = None
        self.end_event = None

    def status(self):
        return {
            "file": self.name,
            "active": self.worker.is_alive(),
            "saved": self.saved,
            "limit_reached": self.full,
            "limit_kind": self.limit_kind,
            "frames_written": self.frames_written,
            "error": self.error,
            "dropped": self.dropped,
            "skipped_frames": self.skipped_frames,
            "bytes": self.bytes,
        }

    def command(self, backend, command):
        self.submit(
            {
                "type": "input",
                "time": time.monotonic(),
                "backend": backend,
                "command": command,
                "status": "submitted",
            }
        )

    @property
    def full(self):
        return self.limit_kind is not None

    @property
    def accepting(self):
        return not (self.error or self.full or self.closing.is_set())

    def submit(self, event, frame=None, *, share_frame=False):
        if not self.accepting:
            return
        sample = None
        now = event["time"]
        if frame is not None and now >= self.next_frame:
            self.next_frame = now + 1 / self.settings.record_fps
            if self.queue.full():
                self.skipped_frames += 1
                self.dropped += 1
                return
            if self.frame_slots.acquire(blocking=False):
                try:
                    sample = frame if share_frame and not frame.flags.writeable else frame.copy()
                except MemoryError:
                    self.frame_slots.release()
                    self.skipped_frames += 1
                except BaseException:
                    self.frame_slots.release()
                    raise
            else:
                self.skipped_frames += 1
        with self.submit_lock:
            if self.accepting:
                try:
                    self.queue.put_nowait((event, sample))
                    return
                except queue.Full:
                    self.dropped += 1
        if sample is not None:
            self.frame_slots.release()

    def _write_event(self, archive, index, event, frame=None):
        if len(archive.filelist) + 2 > MAX_ARCHIVE_ENTRIES:
            self.limit_kind = "entries"
            return False
        event = dict(event)
        image = None
        if frame is not None:
            pixels = (frame.shape, frame.dtype, pixel_digest(frame)) if self.last_pixels is not None else None
            if pixels is None or pixels != self.last_pixels:
                ok, encoded = cv2.imencode(".png", frame, FRAME_PNG_PARAMS)
                if not ok:
                    raise ValueError("Could not encode a diagnostic frame")
                png = sha256(encoded).digest()
                if png == self.last_png:
                    self.last_pixels = frame.shape, frame.dtype, pixel_digest(frame)
                else:
                    self.last_pixels = None
                    self.last_png = png
                    image = memoryview(encoded).cast("B")
                    self.last_image = f"frames/{index:08d}.png"
        if image is not None and len(archive.filelist) + 3 > MAX_ARCHIVE_ENTRIES:
            self.limit_kind = "entries"
            return False
        if event["type"] == "frame":
            event["image"] = self.last_image if frame is not None else None
        content = json.dumps(event, separators=(",", ":")).encode("utf8")
        if len(content) > 1024**2:
            raise ValueError("A diagnostic event is too large")
        expected = (
            archive.fp.tell()
            + len(content)
            + (len(archive.filelist) + 3) * 180
            + 4096
        )
        if expected > self.limit:
            self.limit_kind = "size"
            return False
        if image is not None:
            if expected + len(image) > self.limit:
                self.limit_kind = "size"
                return False
            archive.writestr(event["image"], image)
        archive.writestr(f"events/{index:08d}.json", content)
        if frame is not None:
            self.frames_written += 1
        self.bytes = archive.fp.tell()
        return True

    def _write(self):
        partial = self.folder / (self.name + ".partial")
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            manifest = {
                "version": 1,
                "mode": "play",
                "clock": self.started,
                "settings": asdict(self.settings),
                "frame_format": "png",
                "frames": "sampled full capture before viewport crop",
                "input_semantics": "commands submitted to the input backend, without game acknowledgement",
            }
            manifest_bytes = json.dumps(manifest).encode("utf8")
            if len(manifest_bytes) > 1024**2:
                raise ValueError("The profile is too large for a diagnostic recording")
            with ZipFile(partial, "w", compression=ZIP_STORED) as archive:
                archive.writestr("manifest.json", manifest_bytes)
                index = 0
                while not self.closing.is_set() or not self.queue.empty():
                    item = self.queue.get()
                    if item is None:
                        break
                    event, frame = item
                    try:
                        if not self._write_event(archive, index, event, frame):
                            break
                        index += 1
                    finally:
                        if frame is not None:
                            del item, frame
                            self.frame_slots.release()
                if self.end_event is not None and not self.full:
                    self._write_event(archive, index, self.end_event)
                archive.writestr(
                    "summary.json",
                    json.dumps(
                        {
                            "dropped_events": self.dropped,
                            "skipped_frames": self.skipped_frames,
                            "limit_reached": self.full,
                            "limit_kind": self.limit_kind,
                            "frames_written": self.frames_written,
                        }
                    ),
                )
            partial.replace(self.folder / self.name)
            self.saved = True
            self.bytes = (self.folder / self.name).stat().st_size
            owned = []
            for path in self.folder.glob("trace-*.zip"):
                match = re.fullmatch(
                    r"trace-(\d{8}T\d{6})(?:\.(\d{6}))?Z-[a-f0-9]{32}\.zip", path.name
                )
                if not match:
                    continue
                try:
                    info = path.lstat()
                except FileNotFoundError:
                    continue
                if stat.S_ISREG(info.st_mode):
                    owned.append((
                        path.name == self.name,
                        match[1] + (match[2] or "000000"),
                        info.st_mtime_ns,
                        path,
                    ))
            for *_, old in sorted(
                owned, key=lambda item: (*item[:-1], item[-1].name), reverse=True
            )[3:]:
                old.unlink(missing_ok=True)
        except MemoryError:
            self.error = "Not enough memory to save the diagnostic recording."
        except (OSError, ValueError, TypeError, cv2.error) as error:
            self.error = str(error) or type(error).__name__
        finally:
            with self.submit_lock:
                self.closing.set()
            while True:
                try:
                    item = self.queue.get_nowait()
                except queue.Empty:
                    break
                if item is not None and item[1] is not None:
                    self.frame_slots.release()
            try:
                partial.unlink(missing_ok=True)
            except OSError as error:
                self.error = self.error or str(error)

    def __enter__(self):
        self.previous_observer = getattr(self.device, "observer", None)
        self.device.observer = self.command
        try:
            self.worker.start()
        except RuntimeError:
            self.device.observer = self.previous_observer
            raise
        return self

    def __exit__(self, kind, value, traceback):
        self.device.observer = self.previous_observer
        self.end_event = {
            "type": "end",
            "time": time.monotonic(),
            "error": str(value)[:4000] if value and not isinstance(value, Cancelled) else None,
        }
        with self.submit_lock:
            self.closing.set()
            if self.worker.is_alive():
                try:
                    self.queue.put_nowait(None)
                except queue.Full:
                    pass
        self.worker.join(6)


@contextmanager
def recorded_frames(path, *, share_frames=False):
    with ZipFile(path) as archive:
        if len(archive.infolist()) > MAX_ARCHIVE_ENTRIES:
            raise ValueError("Recording metadata is too large")
        try:
            metadata = archive.getinfo("manifest.json")
        except KeyError:
            raise ValueError("The ZIP has no Alyp recording manifest") from None
        if metadata.file_size > 1024**2:
            raise ValueError("Recording metadata is too large")
        manifest = json.loads(archive.read(metadata))
        if not isinstance(manifest, dict):
            raise ValueError("Invalid Alyp recording manifest")
        if type(manifest.get("version")) is not int or manifest["version"] != 1:
            raise ValueError("Unsupported diagnostic recording version")

        def frames():
            previous_image = previous_frame = None
            for item in archive.infolist():
                if not item.filename.startswith("events/") or not item.filename.endswith(".json"):
                    continue
                if item.file_size > 1024**2:
                    raise ValueError("Recording event is too large")
                event = json.loads(archive.read(item))
                if not isinstance(event, dict):
                    raise ValueError(f"Invalid recording event in {item.filename}")
                image = event.get("image")
                if event.get("type") != "frame" or not image:
                    continue
                for key in ("time", "captured") if "captured" in event else ("time",):
                    value = event.get(key)
                    if (
                        type(value) not in (int, float)
                        or not -float_info.max <= value <= float_info.max
                    ):
                        raise ValueError("Invalid recorded timestamp")
                if not isinstance(image, str) or not image.startswith("frames/"):
                    raise ValueError("Invalid recorded frame")
                if image == previous_image:
                    yield float(event["time"]), previous_frame, event
                    continue
                previous_frame = None
                try:
                    info = archive.getinfo(image)
                except KeyError:
                    raise ValueError(f"The recording is missing the frame referenced by {item.filename}") from None
                if info.file_size > 128 * 1024**2:
                    raise ValueError("Recorded frame is too large")
                payload = archive.read(info)
                if len(payload) < 24 or payload[:8] != b"\x89PNG\r\n\x1a\n":
                    raise ValueError("Invalid recorded PNG")
                width, height = struct.unpack(">II", payload[16:24])
                if not 0 < width <= 16384 or not 0 < height <= 16384 or width * height > 100000000:
                    raise ValueError("Recorded image dimensions are too large")
                frame = cv2.imdecode(np.frombuffer(payload, np.uint8), cv2.IMREAD_COLOR)
                del payload
                if frame is None:
                    raise ValueError("Could not decode a recorded frame")
                if share_frames:
                    frame.flags.writeable = False
                    previous_image, previous_frame = image, frame
                yield float(event["time"]), frame, event
                del frame

        yield manifest, frames()
