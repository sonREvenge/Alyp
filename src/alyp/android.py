import os
import queue
import re
import subprocess
import sys
import threading
import time
import unicodedata
from contextlib import contextmanager
from functools import partial
from math import inf, nextafter

import cv2
import numpy as np

from ._vision_native import bgr_plane, scene_within_limits
from .adb import Cancelled, adb_path, device_states, devices, execute, network_address
from .resources import asset_folder
from .settings import brawler_key, catalog_by_key


class CaptureUnavailable(ValueError):
    pass


class TouchUnavailable(RuntimeError):
    pass


INITIAL_CAPTURE_TIMEOUT = 30


class Device:
    focus_scope = ("displays",)

    def __init__(self, serial=None, cancel=None):
        self.cancel = cancel
        available = devices(cancel, include_aliases=serial is not None)
        if serial is None and len(available) == 1:
            serial = available[0]
        if serial not in available:
            raise ValueError(f"Select a connected ADB device. Available devices {available}")
        self.serial = serial
        self.prefix = [adb_path(), "-s", serial]
        self.observer = None

    def run(self, *args, timeout=10, cancel=None):
        result = execute(
            [*self.prefix, *args],
            timeout=timeout,
            cancel=cancel if cancel is not None else getattr(self, "cancel", None),
        )
        if self.observer and args[:2] == ("shell", "input"):
            self.observer("adb", args)
        return result

    def screenshot(self, cancel=None, *, encoded=False, timeout=10):
        data = self.run("exec-out", "screencap", "-p", cancel=cancel, timeout=timeout)
        image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR) if data else None
        if image is None:
            raise CaptureUnavailable("Could not read the Android frame")
        return data if encoded else image

    def transport_state(self, cancel=None):
        executable, _, serial = self.prefix
        return device_states(cancel, executable=executable, timeout=3).get(serial, "missing")

    def reconnect_network(self, cancel=None):
        executable, _, serial = self.prefix
        if not network_address(serial):
            return False
        reply = execute([executable, "connect", serial], timeout=3, cancel=cancel)
        return reply.strip() in (f"connected to {serial}".encode(), f"already connected to {serial}".encode())

    def game_visible(self, package, cancel=None):
        def focused_window(scope):
            windows = self.run("shell", "dumpsys", "window", *scope, cancel=cancel)
            return re.search(rb"\bmCurrentFocus=([^\r\n]*)", windows)

        focus = focused_window(self.focus_scope)
        if not focus and self.focus_scope:
            focus = focused_window(())
            if focus:
                self.focus_scope = ()
        component = rb"(?<![\w.])" + re.escape(package.encode()) + rb"/"
        if focus and focus[1].strip() != b"null":
            return re.search(component, focus[1]) is not None
        activities = self.run("shell", "dumpsys", "activity", "activities", cancel=cancel)
        return any(
            re.search(component, line) is not None
            for line in activities.splitlines()
            if re.search(rb"(?:topResumedActivity|mResumedActivity|ResumedActivity):?\s*[=:]", line)
        )

    def keyboard_visible(self, package, *, cancel=None):
        try:
            state = self.run("shell", "dumpsys", "input_method", timeout=2, cancel=cancel)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            return False
        editor = re.search(
            rb"^([ \t]*)m(?:CurrentTextBoxAttribute|InputEditorInfo):\r?\n"
            rb"(?:\1[ \t]+[^\r\n]*\r?\n){0,12}?\1[ \t]+packageName=(\S+)",
            state, re.MULTILINE,
        )
        return (
            editor is not None
            and editor[2] == package.encode()
            and re.search(rb"\bm(?:InputShown|IsInputViewShown)=true\b", state) is not None
        )

    def text(self, value, *, cancel=None):
        if not isinstance(value, str) or len(value) > 40:
            raise ValueError("Invalid search text")
        row = catalog_by_key().get(brawler_key(value))
        name = row["name"] if row else value
        ascii_value = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
        terms = re.findall(r"[A-Za-z0-9][A-Za-z0-9.-]*", ascii_value)
        if not terms:
            raise ValueError("Invalid search text")
        self.run("shell", "input", "text", terms[0] if "&" in name else "%s".join(terms), cancel=cancel)

    def reopen_if_stopped(self, package, cancel):
        try:
            self.run("shell", "pidof", package, cancel=cancel)
            return False
        except subprocess.CalledProcessError as error:
            if error.returncode != 1 or error.stdout or error.stderr:
                raise
        self.open_game(package, cancel)
        return True

    def open_game(self, package, cancel, *, restart=False):
        output = self.run(
            "shell",
            "cmd",
            "package",
            "resolve-activity",
            "--brief",
            "-a",
            "android.intent.action.MAIN",
            "-c",
            "android.intent.category.LAUNCHER",
            package,
            cancel=cancel,
        ).decode(errors="replace")
        component = next(
            (
                line
                for line in reversed(output.splitlines())
                if re.fullmatch(re.escape(package) + r"/[A-Za-z0-9_.$]+", line)
            ),
            None,
        )
        if not component:
            raise ValueError("Could not find the Android game launcher")
        if restart:
            self.run("shell", "am", "force-stop", package, cancel=cancel)
        result = self.run("shell", "am", "start", "-n", component, cancel=cancel)
        if b"Error:" in result:
            raise ValueError("Android could not reopen the game")


def video_dimensions(w, h, limit):
    if not limit or max(w, h) <= limit:
        return None
    scale = (limit // 2) / max(w, h)
    return max(2, round(w * scale) * 2), max(2, round(h * scale) * 2)


def capture_size(shape, limit):
    if shape is None:
        return None
    size = video_dimensions(shape[1], shape[0], limit)
    return f"{size[0]}x{size[1]}" if size else None


VIDEO_RETRY_INTERVAL = 10
VIDEO_RETRY_LIMIT = 120
VIDEO_RESUME_INTERVAL = 1
VIDEO_START_TIMEOUT = 5
VIDEO_COMPATIBLE_LONG_EDGE = 960
VIDEO_PROBE_SIZE = (64, 36)
VIDEO_PROBE_CHANGE = 8


def _capture_probe(image):
    return cv2.resize(image, VIDEO_PROBE_SIZE, interpolation=cv2.INTER_AREA)


def video_pixels(frame, reformatter=None, limit=0):
    if reformatter is None:
        from av.video.reformatter import VideoReformatter

        reformatter = VideoReformatter()
    size = video_dimensions(frame.width, frame.height, limit)
    if size:
        image = reformatter.reformat(frame, *size, format="bgr24", interpolation="AREA")
    else:
        image = reformatter.reformat(frame, format="bgr24")
    plane = image.planes[0]
    if plane.line_size <= 0:
        return image.to_ndarray()
    return bgr_plane(memoryview(plane).toreadonly(), image.width, image.height, plane.line_size)


def _stream_process(command, *, stdin=None, stderr=subprocess.DEVNULL):
    if sys.platform == "win32":
        from asyncio.windows_utils import Popen
    else:
        Popen = subprocess.Popen
    return Popen(command, stdin=stdin, stdout=subprocess.PIPE, stderr=stderr,
                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def _stream_chunk(process):
    if sys.platform != "win32":
        from select import POLLIN, poll

        readable = poll()
        readable.register(process.stdout, POLLIN)
        while not readable.poll(250):
            if process.poll() is not None:
                return b""
        return process.stdout.read1(65536)

    import _winapi

    try:
        read, error = _winapi.ReadFile(process.stdout.fileno(), 65536, overlapped=True)
        if error == _winapi.ERROR_IO_PENDING:
            ready = _winapi.WaitForMultipleObjects([read.event, process._handle], False, _winapi.INFINITE)
            if ready == _winapi.WAIT_OBJECT_0 + 1:
                read.cancel()
        _, error = read.GetOverlappedResult(True)
    except BrokenPipeError:
        return b""
    if error in (_winapi.ERROR_BROKEN_PIPE, _winapi.ERROR_OPERATION_ABORTED):
        return b""
    if error:
        raise OSError(error, "Could not read Android stream")
    return read.getbuffer()


class Frames:
    def __init__(
        self, device, mode="auto", shape=None, max_dimension=0, bitrate=6000000, cancel=None,
        initial_snapshot=None,
    ):
        self.size = capture_size(shape, max_dimension)
        self.max_dimension = max_dimension
        self.reformatter = None
        self.alternate_size = (
            None if self.size else capture_size(shape, VIDEO_COMPATIBLE_LONG_EDGE)
        )
        self.bitrate = bitrate
        self.decoded = self.snapshots = self.used = 0
        self.device = device
        self.cancel = cancel
        self.mode = mode
        self.backend = "snapshot" if mode == "snapshot" else "video"
        self.last_backend = None
        self.condition = threading.Condition()
        self.done = threading.Event()
        self.process = None
        self.aborted = self.received = False
        self.latest = None
        self.stall_probe = None
        self.initial_snapshot = initial_snapshot
        self._capture_tick = self._capture_stamp = initial_snapshot[0] if initial_snapshot else 0.0
        self.error = None
        self.thread = None if mode == "snapshot" else threading.Thread(target=self._read, daemon=True)

    @property
    def captured(self):
        return self.decoded + self.snapshots

    def _capture_timestamp(self):
        tick = time.monotonic()
        if tick < self._capture_tick:
            return tick
        self._capture_tick = tick
        self._capture_stamp = max(tick, nextafter(self._capture_stamp, inf))
        return self._capture_stamp

    def _publish(self, image):
        with self.condition:
            if self.aborted or self.done.is_set():
                return False
            first = not self.received
            self.received = True
            self.backend = "video"
            self.decoded += 1
            self.latest = self._capture_timestamp(), image
            self.condition.notify_all()
            return first

    def _abort_video(self):
        self.aborted = True
        if self.process and self.process.poll() is None:
            self.process.kill()

    def _startup_deadline(self, process):
        with self.condition:
            if self.process is process and not self.received:
                self._abort_video()

    def _check_stalled_video(self, image):
        with self.condition:
            if self.backend != "snapshot" or not self.received or self.aborted:
                return
            latest, process = self.latest, self.process
            if latest is None or process is None:
                return
            probe = self.stall_probe
        stamp, video_frame = latest
        if probe is None or probe[0] != stamp:
            width, height = VIDEO_PROBE_SIZE
            preview = video_frame.reformat(width, height, format="bgr24", interpolation="AREA")
            probe = stamp, preview.to_ndarray()
        same_scene = scene_within_limits(_capture_probe(image), probe[1], VIDEO_PROBE_CHANGE)
        with self.condition:
            if self.latest is latest and self.process is process and not self.aborted:
                self.stall_probe = probe
                if not same_scene:
                    self._abort_video()

    def _capture_video(self, size):
        import av

        args = [
            *self.device.prefix,
            "exec-out",
            "screenrecord",
            "--output-format=h264",
            "--bit-rate",
            str(self.bitrate),
            *(("--size", size) if size else ()),
            "-",
        ]
        with _stream_process(args) as process:
            with self.condition:
                if self.done.is_set():
                    process.kill()
                    return False
                self.process = process
                self.aborted = self.received = False
            watchdog = threading.Timer(
                VIDEO_START_TIMEOUT, self._startup_deadline, args=(process,)
            )
            watchdog.daemon = True
            clean_end = False
            try:
                watchdog.start()
                codec = av.CodecContext.create("h264", "r")
                codec.thread_count = 1
                while not self.done.is_set() and not self.aborted:
                    chunk = _stream_chunk(process)
                    for packet in codec.parse(chunk):
                        for frame in codec.decode(packet):
                            if self._publish(frame):
                                watchdog.cancel()
                    if not chunk:
                        for frame in codec.decode(None):
                            if self._publish(frame):
                                watchdog.cancel()
                        clean_end = process.wait(timeout=0.2) == 0
                        break
            except (av.error.FFmpegError, OSError, subprocess.TimeoutExpired):
                pass
            finally:
                watchdog.cancel()
                with self.condition:
                    if process.poll() is None:
                        process.kill()
                    self.process = None
        with self.condition:
            return self.received and not self.aborted and clean_end

    def _read(self):
        retry = VIDEO_RETRY_INTERVAL
        size = self.size
        alternate = self.alternate_size
        tried_alternate = False
        try:
            while not self.done.is_set() and not (self.cancel and self.cancel()):
                attempt_started = time.monotonic()
                if self._capture_video(size):
                    if self.mode == "auto":
                        with self.condition:
                            self.backend = "snapshot"
                            self.condition.notify_all()
                    retry = VIDEO_RETRY_INTERVAL
                    tried_alternate = False
                    continue
                if self.done.is_set() or (self.cancel and self.cancel()):
                    return
                if self.received and time.monotonic() - attempt_started >= VIDEO_RETRY_INTERVAL:
                    retry = VIDEO_RETRY_INTERVAL
                if size != alternate and not tried_alternate and not self.received:
                    tried_alternate = True
                    size, alternate = alternate, size
                    continue
                if self.mode == "video":
                    message = (
                        "Android H.264 stream stopped"
                        if self.received
                        else "Android H.264 encoder produced no frames"
                    )
                    raise CaptureUnavailable(message)
                with self.condition:
                    self.backend = "snapshot"
                    self.latest = None
                    self.condition.notify_all()
                delay = (
                    min(retry, VIDEO_RESUME_INTERVAL)
                    if self.received and retry == VIDEO_RETRY_INTERVAL
                    else retry
                )
                if self.done.wait(delay):
                    return
                retry = min(VIDEO_RETRY_LIMIT, retry * 2)
                if tried_alternate and not self.received:
                    size, alternate = alternate, size
                tried_alternate = False
        except Exception as exc:
            with self.condition:
                self.error = exc
                self.condition.notify_all()

    def next(self, after, timeout=None):
        with self.condition:
            snapshot, self.initial_snapshot = self.initial_snapshot, None
            if snapshot is not None and (self.mode == "video" or snapshot[0] <= after):
                snapshot = None

            def available():
                return (
                    self.error
                    or self.done.is_set()
                    or self.backend == "snapshot"
                    or (self.latest and self.latest[0] > after)
                    or snapshot is not None
                )

            warming_up = timeout is None and self.mode == "auto" and self.latest is None
            if timeout is None:
                timeout = 0.25 if warming_up else 12
            if self.mode == "auto" and self.latest is not None:
                timeout = min(timeout, 1.0)
            deadline = time.monotonic() + timeout
            while not available():
                if self.cancel and self.cancel():
                    raise Cancelled()
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self.condition.wait(min(remaining, 0.1) if self.cancel else remaining)
            if self.cancel and self.cancel():
                raise Cancelled()
            ready = available()
            if not ready and self.mode == "auto":
                self.backend = "snapshot"
                ready = True
            if self.error:
                raise self.error
            if not ready or self.done.is_set():
                raise TimeoutError("No new Android frame")
            latest = self.latest if self.latest and self.latest[0] > after else None
            if snapshot is not None and (latest is None or snapshot[0] >= latest[0]):
                self.last_backend = "snapshot"
                self.snapshots += 1
                self.used += 1
                return snapshot
        if latest is None:
            with self.condition:
                stamp = self._capture_timestamp()

            def snapshot_interrupted():
                nonlocal latest
                if self.done.is_set() or (self.cancel and self.cancel()):
                    raise Cancelled()
                with self.condition:
                    if self.backend == "video" and self.latest and self.latest[0] > after:
                        latest = self.latest
                return latest is not None

            cancel = snapshot_interrupted if self.mode == "auto" else self.cancel
            try:
                image = self.device.screenshot(cancel=cancel) if cancel else self.device.screenshot()
            except (Cancelled, OSError, subprocess.SubprocessError, CaptureUnavailable):
                if self.mode != "auto" or not snapshot_interrupted():
                    raise
            else:
                self.snapshots += 1
                if self.mode == "auto" and snapshot_interrupted():
                    del image
                else:
                    if self.mode == "auto":
                        self._check_stalled_video(image)
                    self.last_backend = "snapshot"
        if latest is not None:
            stamp, frame = latest
            if self.reformatter is None:
                from av.video.reformatter import VideoReformatter

                self.reformatter = VideoReformatter()
            image = video_pixels(frame, self.reformatter, self.max_dimension)
            self.last_backend = "video"
        self.used += 1
        return stamp, image

    def __enter__(self):
        if self.thread is not None:
            self.thread.start()
        return self

    def __exit__(self, *_):
        with self.condition:
            self.done.set()
            self._abort_video()
            self.latest = self.initial_snapshot = None
            self.stall_probe = None
            self.condition.notify_all()
        if self.thread is not None:
            self.thread.join(11)
        self.reformatter = None


class Surface:
    def __init__(self, shape, viewport=(0, 0, 1, 1)):
        h, w = shape[:2]
        left, top, right, bottom = viewport
        self.x = min(w - 1, round(left * w))
        self.y = min(h - 1, round(top * h))
        self.w = max(1, round(right * w) - self.x)
        self.h = max(1, round(bottom * h) - self.y)

    def pixels(self, point):
        x, y = point
        x = min(max(x, 0), 1)
        y = min(max(y, 0), 1)
        return str(self.x + round(x * (self.w - 1))), str(self.y + round(y * (self.h - 1)))

    def crop(self, frame):
        return frame[self.y : self.y + self.h, self.x : self.x + self.w]


class Touch(Surface):
    supports_hold = True

    def __init__(self, process, shape, viewport=(0, 0, 1, 1), observer=None, cancel=None):
        super().__init__(shape, viewport)
        self.process = process
        self.moving = False
        self.last_direction = None
        self.last_move = 0.0
        self.backend = "multitouch"
        self.attacking = False
        self.attack_update = None
        self.observer = observer
        self.cancel = cancel
        self.condition = threading.Condition()
        self.deadline = None
        self.error = None
        self.closed = False

    def __enter__(self):
        self.watcher = threading.Thread(target=self._watch, daemon=True)
        self.watcher.start()
        return self

    def __exit__(self, *_):
        with self.condition:
            self.closed = True
            self.condition.notify()
        self.watcher.join(2)

    def _watch(self):
        with self.condition:
            while not self.closed:
                if self.deadline is None:
                    self.condition.wait()
                    continue
                remaining = self.deadline - time.monotonic()
                if self.cancel and self.cancel():
                    self.error = Cancelled()
                elif remaining <= 0:
                    self.error = TimeoutError("Android touch input stalled")
                else:
                    self.condition.wait(min(0.1, remaining) if self.cancel else remaining)
                    continue
                if self.process.poll() is None:
                    try:
                        self.process.kill()
                    except ProcessLookupError:
                        pass
                return

    def send(self, command):
        with self.condition:
            if self.error:
                raise self.error
            if self.cancel and self.cancel():
                raise Cancelled()
            if self.process.poll() is not None:
                raise BrokenPipeError("Android touch service stopped")
            self.deadline = time.monotonic() + 1
            self.condition.notify()
        try:
            self.process.stdin.write(command + "\n")
            self.process.stdin.flush()
        finally:
            with self.condition:
                self.deadline = None
                self.condition.notify()
                error = self.error
            if error:
                raise error
            if self.cancel and self.cancel():
                raise Cancelled()
        if self.observer:
            self.observer("multitouch", command)

    def at(self, finger, point):
        x, y = self.pixels(point)
        self.send(f"at {finger} {x} {y}")

    def move(self, direction, origin):
        if direction is None:
            if self.moving:
                self.send("up 0")
            self.moving = False
            return
        now = time.monotonic()
        if self.moving and now - self.last_move >= 0.85:
            self.send("up 0")
            self.moving = False
        if self.moving and direction == self.last_direction and now - self.last_move < 0.35:
            return
        if not self.moving:
            self.at(0, origin)
        dx, dy = direction
        self.at(0, (origin[0] + dx * 0.075 * self.h / self.w, origin[1] + dy * 0.075))
        self.moving = True
        self.last_direction, self.last_move = direction, now

    def tap(self, point, aim=None):
        coordinates = self.pixels(point)
        if aim is not None:
            coordinates += self.pixels(
                (point[0] + aim[0] * 0.09 * self.h / self.w, point[1] + aim[1] * 0.09)
            )
        self.send("tap 1 " + " ".join(coordinates))

    def reset(self):
        self.send("reset")
        self.moving = False
        self.attacking = False
        self.attack_update = None

    def hold(self, point, aim):
        now = time.monotonic()
        position = self.pixels(
            (point[0] + aim[0] * 0.09 * self.h / self.w, point[1] + aim[1] * 0.09)
        )
        if not self.attacking:
            self.at(1, point)
            self.attacking = True
        elif self.attack_update is not None:
            previous, sent = self.attack_update
            if position == previous and now - sent < 0.35:
                return False
        self.send("at 1 " + " ".join(position))
        self.attack_update = position, now
        return True

    def release_attack(self):
        if self.attacking:
            self.send("up 1")
            self.attacking = False
            self.attack_update = None


@contextmanager
def bridge_session(device, shape, viewport, *, cancel=None):
    remote = "/data/local/tmp/alyp-touch.jar"
    device.run("push", str(asset_folder() / "touch.jar"), remote, cancel=cancel)
    if cancel is None:
        cancel = getattr(device, "cancel", None)
    if cancel and cancel():
        raise Cancelled()
    args = [
        *device.prefix,
        "shell",
        "-T",
        f"CLASSPATH={remote}",
        "app_process",
        "/",
        "io.alyp.Touch",
    ]
    read_fd, write_fd = os.pipe()
    with (
        os.fdopen(read_fd, "rb") as child_input,
        os.fdopen(write_fd, "w", encoding="utf8") as commands,
        _stream_process(args, stdin=child_input, stderr=subprocess.STDOUT) as p,
    ):
        child_input.close()
        p.stdin = commands
        output = queue.Queue(maxsize=1)
        announced = threading.Event()
        ended = threading.Event()

        def publish(message):
            try:
                output.put_nowait(message)
            except queue.Full:
                pass

        def drain():
            try:
                line = b""
                while not ended.is_set() and (chunk := _stream_chunk(p)):
                    if announced.is_set():
                        continue
                    parts = (line + bytes(chunk)).split(b"\n")
                    line = parts.pop()[:4097]
                    for part in parts:
                        message = part[:4097].decode("utf8", errors="replace").strip()
                        if message == "READY":
                            announced.set()
                            break
                        publish(message)
                if line and not announced.is_set():
                    publish(line.decode("utf8", errors="replace").strip())
            except OSError:
                pass
            finally:
                ended.set()

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        ready = False
        try:
            deadline = time.monotonic() + 8
            while not announced.is_set():
                if cancel and cancel():
                    raise Cancelled()
                if ended.is_set():
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Android touch service did not become ready")
                announced.wait(min(0.1, remaining))
            if cancel and cancel():
                raise Cancelled()
            if not announced.is_set() or ended.is_set() or p.poll() is not None:
                message = output.get_nowait() if not output.empty() else "service exited"
                raise TouchUnavailable(f"Touch service unavailable ({message})")
            ready = True
            with Touch(
                p, shape, viewport, observer=getattr(device, "observer", None), cancel=cancel
            ) as touch:
                yield touch
        finally:
            try:
                p.stdin.close()
            except BrokenPipeError:
                pass
            if not ready and p.poll() is None:
                p.kill()
            try:
                p.wait(timeout=2)
            except subprocess.TimeoutExpired:
                p.kill()
            ended.set()
            reader.join(2)


class ShellTouch(Surface):
    backend = "ADB gestures"
    supports_hold = False

    def __init__(self, device, shape, viewport, *, cancel=None):
        super().__init__(shape, viewport)
        self.run = device.run if cancel is None else partial(device.run, cancel=cancel)

    def move(self, direction, origin):
        if direction:
            end = (
                origin[0] + direction[0] * 0.075 * self.h / self.w,
                origin[1] + direction[1] * 0.075,
            )
            self.run(
                "shell", "input", "swipe", *self.pixels(origin), *self.pixels(end), "140"
            )

    def tap(self, point, aim=None):
        if aim:
            end = (point[0] + aim[0] * 0.09 * self.h / self.w, point[1] + aim[1] * 0.09)
            self.run("shell", "input", "swipe", *self.pixels(point), *self.pixels(end), "60")
        else:
            self.run("shell", "input", "tap", *self.pixels(point))

    def press(self, point, seconds):
        position = self.pixels(point)
        self.run("shell", "input", "swipe", *position, *position, str(round(seconds * 1000)))

    def reset(self):
        pass

    def hold(self, point, aim):
        raise ValueError("Charged attacks require multitouch input. Use automatic or bridge input.")

    def release_attack(self):
        pass


class AdaptiveTouch:
    def __init__(self, primary, fallback):
        self.active, self.fallback = primary, fallback

    @property
    def backend(self):
        return self.active.backend

    @property
    def supports_hold(self):
        return self.active.supports_hold

    def _call(self, method, *args):
        try:
            return getattr(self.active, method)(*args)
        except (BrokenPipeError, ConnectionResetError):
            if self.active is self.fallback:
                raise
            self.active = self.fallback
            return getattr(self.active, method)(*args)

    def tap(self, point, aim=None):
        self._call("tap", point, aim)

    def press(self, point, seconds):
        self._call("press", point, seconds)

    def move(self, direction, origin):
        self._call("move", direction, origin)

    def reset(self):
        self._call("reset")

    def hold(self, point, aim):
        return self._call("hold", point, aim)

    def release_attack(self):
        self._call("release_attack")


@contextmanager
def touch_session(device, shape, mode="auto", viewport=(0, 0, 1, 1), *, cancel=None):
    from contextlib import ExitStack

    with ExitStack() as stack:
        touch = None
        if mode != "shell":
            try:
                touch = stack.enter_context(bridge_session(device, shape, viewport, cancel=cancel))
            except (OSError, subprocess.SubprocessError, RuntimeError):
                if mode == "bridge":
                    raise
        fallback = ShellTouch(device, shape, viewport, cancel=cancel)
        yield AdaptiveTouch(touch, fallback) if touch and mode == "auto" else touch or fallback
