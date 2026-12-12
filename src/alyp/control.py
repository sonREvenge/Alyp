import base64
import re
import threading
import time
from concurrent.futures import Future
from dataclasses import dataclass, replace
from uuid import uuid4

from .adb import Cancelled, devices, emulator_boot, emulator_identity, emulator_port, emulator_transports
from .history import data_folder, user_data_folder
from .ipc import Endpoint
from .resources import configure_opencv
from .settings import MENU_FRAME_MAX_AGE, brawler_key
from .events import EventWriter

PREVIEW_BOUNDS = (1280, 720)
QUEUE_PAGE_SIZE = 16


@dataclass(frozen=True)
class SavedFrame:
    full: bytes
    preview: bytes


def queue_text(entries, page):
    total = max(1, (len(entries) + QUEUE_PAGE_SIZE - 1) // QUEUE_PAGE_SIZE)
    if not 1 <= page <= total:
        raise ValueError(f"Choose a queue page between 1 and {total}.")
    start = (page - 1) * QUEUE_PAGE_SIZE
    lines = [f"Page {page} of {total}"] if total > 1 else []
    for index, entry in enumerate(entries[start:start + QUEUE_PAGE_SIZE], start + 1):
        if not isinstance(entry, dict):
            entry = vars(entry)
        lines.append(f"{index}. {entry['brawler'] or 'Current selection'} ({entry['style']})")
    return "\n".join(lines) or "The queue is empty."


class Controller:
    def __init__(self, settings, serial=None, folder=None, *, settings_for_start=None):
        self.settings = settings
        self.settings_for_start = settings_for_start
        self.serial = serial
        self.folder = folder or data_folder()
        self.session_folder = folder or user_data_folder()
        self.endpoint = Endpoint(self.session_folder, serial) if serial else None
        self.owner = False
        self.cached_images = {}
        self.failed = False
        self.stop_event = threading.Event()
        self.closed = threading.Event()
        self.pause_event = threading.Event()
        self.restart_event = threading.Event()
        self.lock = threading.RLock()
        self.worker = None
        self.startup = None
        self._latest = None
        self.frame_id = 0
        self.preview_id = 0
        self.frame_source = uuid4().hex
        self.state = "Ready"
        self.phase = None
        self.frame_current = False
        self.events = None
        self.log_error = None
        self.log_dropped = 0
        self.last_event = None
        self.recorder = None
        self.selection = None
        self.confirmed_selection = None

    def _endpoint(self):
        if self.endpoint is None:
            available = devices()
            if len(available) != 1:
                raise ValueError(
                    f"Select a connected ADB device. Available devices {available}"
                )
            self.serial = available[0]
            self.endpoint = Endpoint(self.session_folder, self.serial)
        return self.endpoint

    def _remote(self, command):
        if self.owner:
            return None
        if self.endpoint is None and not any((self.session_folder / "sessions").glob("*.json")):
            return None
        endpoint = self._endpoint()
        reply = endpoint.request(command)
        if reply is not None or (port := emulator_port(self.serial)) is None:
            return reply
        directory = endpoint.address.parent
        if not any(directory.glob("*.json")):
            return None
        if any(directory.glob(f"boot-{port}-*.json")):
            identifier = emulator_boot(self.serial)
            if identifier is not None:
                boot = Endpoint(self.session_folder, self.serial, boot=(port, identifier))
                if (reply := boot.request(command)) is not None:
                    return reply
        peers = [
            Endpoint(self.session_folder, serial) for serial in emulator_transports(port)
            if serial != self.serial
        ]
        published = [peer for peer in peers if peer.address.is_file()]
        if published:
            _, aliases = emulator_identity(self.serial, port)
            for peer in published:
                if peer.serial in aliases and (reply := peer.request(command)) is not None:
                    return reply
        return None

    def status(self):
        remote = self._remote("state")
        if remote is not None:
            return remote
        return self._status()

    def completed_session(self):
        if self.owner or (self.worker and self.worker.is_alive()):
            return None
        if self.worker is None:
            return {}
        return {"serial": self.serial, "status": self._status_with_preview(None)}

    def bot_text(self, page=None):
        command = "status-text" if page is None else f"queue-page/{page}"
        try:
            reply = self._remote(command)
        except ValueError as error:
            if str(error) != repr(command):
                raise
            status = self.status()
            return status["state"] if page is None else queue_text(status["queue"], page)
        return self._dispatch(command) if reply is None else reply

    def status_with_preview(self, cursor):
        if cursor is not None and (
            not isinstance(cursor, str)
            or not re.fullmatch(r"[0-9a-f]{32}:[0-9]{1,20}", cursor)
        ):
            raise ValueError("Invalid preview cursor")
        command = "state-preview/" + (cursor or "")
        try:
            remote = self._remote(command)
        except ValueError as error:
            if str(error) != repr(command):
                raise
            status = self.status()
            if status["ms"] is not None:
                status["preview_cursor"] = f"{self.frame_source}:{status['frame_id']}"
                if status["preview_cursor"] != cursor:
                    self._attach_image(
                        status,
                        self.snapshot(preview=status.get("compact_preview") is True),
                    )
            else:
                status["preview_cursor"] = None
            return status
        return remote if remote is not None else self._status_with_preview(cursor)

    def poll(self, queue_revision, preview, cursor):
        if not isinstance(queue_revision, str) or not re.fullmatch(r"[0-9a-f]{32}", queue_revision):
            raise ValueError("Invalid queue revision")
        if preview and cursor is not None and (
            not isinstance(cursor, str) or not re.fullmatch(r"[0-9a-f]{32}:[0-9]{1,20}", cursor)
        ):
            raise ValueError("Invalid preview cursor")
        command = f"poll/{queue_revision}/" + ((cursor or "first") if preview else "")
        try:
            remote = self._remote(command)
        except ValueError as error:
            if str(error) != repr(command):
                raise
            return self.status_with_preview(cursor) if preview else self.status()
        return remote if remote is not None else self._dispatch(command)

    def _status_with_preview(self, cursor, queue_revision=None):
        with self.lock:
            status = self._status(queue_revision)
            update = self._latest
        if update is not None and status["preview_cursor"] != cursor:
            self._attach_image(status, self._encode(update, PREVIEW_BOUNDS))
        return status

    @staticmethod
    def _attach_image(status, image):
        if image:
            status["image"] = base64.b64encode(image).decode("ascii")

    def _status(self, queue_revision=None):
        with self.lock:
            events = self.events
            recorder = self.recorder
            active = bool(self.worker and self.worker.is_alive())
            paused = self.pause_event.is_set()
            stopping = active and self.stop_event.is_set()
            phase = (
                "stopping" if stopping else "paused" if active and paused else self.phase
            )
            frame_age = None
            if self._latest and self._latest.captured_at is not None:
                frame_age = max(0, time.monotonic() - self._latest.captured_at)
            receiving = active and not paused and not stopping and not self.failed and self.frame_current
            stale = receiving and (
                phase == "waiting-input" or
                (frame_age is not None and frame_age >= max(self.settings.max_frame_age, MENU_FRAME_MAX_AGE))
            )
            status = {
                "state": self.state,
                "active": active,
                "paused": paused,
                "phase": phase,
                "frame_live": receiving and not stale,
                "frame_stale": stale,
                "ms": round(self._latest.latency) if self._latest else None,
                "frame_age_ms": round(frame_age * 1000) if frame_age is not None else None,
                "frame_id": self.frame_id,
                "preview_cursor": f"{self.frame_source}:{self.preview_id}"
                if self._latest
                else None,
                "compact_preview": True,
                "queue_revision": self.frame_source,
                "progress": self._latest.progress if self._latest else "",
                "queue_index": self._latest.queue_index if self._latest else None,
                "game_mode": (self._latest.game_mode if self._latest else None) or self.settings.game_mode,
                "trophies": self._latest.trophies if self._latest else None,
                "matches": self._latest.matches if self._latest else None,
                "wins": self._latest.wins if self._latest else None,
                "goals": self._latest.goals if self._latest else (),
                "selection": self._pending_selection(),
                "notify_goals": self.settings.notify_goals,
                "delivery": self._latest.delivery if self._latest else "",
                "failed": self.failed,
                "timings": self._latest.timings if self._latest else None,
                "log_error": events.error if events else self.log_error,
                "log_dropped": events.dropped if events else self.log_dropped,
                "recording": recorder.status() if recorder else None,
            }
            if queue_revision != self.frame_source:
                status["queue"] = [vars(entry).copy() for entry in self.settings.queue]
            return status

    def _same_preview(self, update):
        previous = self._latest
        if not self.cached_images or previous is None or isinstance(previous.frame, SavedFrame):
            return False
        if previous.objects != update.objects or previous.path != update.path or previous.aim != update.aim:
            return False
        from ._vision_native import same_canvas
        from .images import stable_pixels

        return stable_pixels(previous.frame) and stable_pixels(update.frame) and (
            previous.frame is update.frame or same_canvas(previous.frame, update.frame)
        )

    def update(self, update):
        with self.lock:
            self.selection = (
                update.selection
                if update.selection
                and update.selection["id"] != self.confirmed_selection
                else None
            )
            if update.frame is not None:
                self.frame_id += 1
                if not self._same_preview(update):
                    self.cached_images.clear()
                    self.preview_id = self.frame_id
                self._latest = update
            self.frame_current = update.frame is not None
            if update.phase is not None:
                self.phase = update.phase
            event = "Match in progress" if update.phase == "playing" else update.state
            if self.events and event not in ("Waiting", self.last_event):
                self.events.emit(event)
                self.last_event = event
            self.state = update.state
            if update.frame is not None or update.phase == "waiting-game":
                self._finish_startup()

    def _finish_startup(self):
        if self.startup is not None and not self.startup.done():
            prefix = "Could not start Alyp on" if self.failed else "Alyp on"
            self.startup.set_result(f"{prefix} {self.serial}\n{self.state}")

    def snapshot(self, *, preview=False):
        data = self._remote("preview" if preview else "frame")
        return (
            data
            if data is not None
            else self._snapshot(PREVIEW_BOUNDS if preview else None)
        )

    def _snapshot(self, bounds=None):
        with self.lock:
            update = self._latest
        return self._encode(update, bounds) if update is not None else None

    def _encode(self, update, bounds):
        if isinstance(update.frame, SavedFrame):
            return update.frame.preview if bounds else update.frame.full
        import cv2
        from .session import overlay

        height, width = update.frame.shape[:2]
        if bounds and width <= bounds[0] and height <= bounds[1]:
            bounds = None
        with self.lock:
            cached = self.cached_images.get(bounds) if self._latest is update else None
            if cached is None and self._latest is update:
                pending = Future()
                self.cached_images[bounds] = pending
            else:
                pending = None
        if cached is not None:
            return cached.result()
        data = None
        try:
            ok, encoded = cv2.imencode(
                ".jpg", overlay(update, bounds), [cv2.IMWRITE_JPEG_QUALITY, 78]
            )
            data = encoded.tobytes() if ok else None
            if pending is not None:
                pending.set_result(data)
            return data
        except BaseException as error:
            if pending is not None:
                pending.set_exception(error)
            raise
        finally:
            if pending is not None and data is None:
                with self.lock:
                    if self.cached_images.get(bounds) is pending:
                        del self.cached_images[bounds]

    def _save_last_frame(self):
        with self.lock:
            update = self._latest
        if update is None or isinstance(update.frame, SavedFrame):
            return
        import cv2

        try:
            full = self._encode(update, None)
            preview = self._encode(update, PREVIEW_BOUNDS)
        except (cv2.error, MemoryError):
            return
        if full and preview:
            with self.lock:
                if self._latest is update:
                    self._latest = replace(update, frame=SavedFrame(full, preview), objects=[], path=())
                    self.cached_images.clear()

    def start(self):
        with self.lock:
            if self.closed.is_set():
                raise ValueError("This controller is closed.")
            if self.worker and self.worker.is_alive():
                raise ValueError("A session is already running")
            settings = self.settings_for_start() if self.settings_for_start else self.settings
            endpoint = self._endpoint()
            port = emulator_port(self.serial)
            identifier, aliases = emulator_identity(self.serial, port) if port is not None else (None, ())
            boot_endpoint = Endpoint(self.session_folder, self.serial, boot=(port, identifier)) if identifier else None
            release = endpoint.serve(
                self._dispatch,
                aliases=tuple(Endpoint(self.session_folder, serial) for serial in aliases),
                boot=boot_endpoint,
            )
            self.owner = True
            self.settings = settings
            self.frame_source = uuid4().hex
            self.frame_id = 0
            self.preview_id = 0
            self.failed = False
            self.log_error = None
            self.log_dropped = 0
            self.last_event = None
            self.recorder = None
            self.cached_images.clear()
            self.pause_event.clear()
            self.restart_event.clear()
            self.stop_event.clear()
            if self.closed.is_set():
                self.stop_event.set()
                release()
                self.owner = False
                raise ValueError("This controller is closed.")
            self._latest = None
            self.frame_current = False
            self.selection = self.confirmed_selection = None
            self.state = "Connecting to Android"
            self.phase = "starting"
            self.startup = Future()
            try:
                self.worker = threading.Thread(target=self._run, args=(release,))
                self.worker.start()
            except BaseException as error:
                self.worker = None
                self.owner = False
                self.failed = True
                self.phase = None
                self.state = str(error) or type(error).__name__
                self._finish_startup()
                release()
                raise
            return self.startup

    def _run(self, release):
        try:
            with EventWriter(self.folder, self.serial, "play") as events:
                self.events = events
                events.emit("Connecting to Android")
                try:
                    configure_opencv()

                    from .android import Device

                    device = Device(self.serial, cancel=self.stop_event.is_set)
                    if self.stop_event.is_set():
                        raise Cancelled()
                    from .session import run

                    run(
                        device,
                        self.settings,
                        self.stop_event,
                        self.update,
                        self.folder,
                        self.pause_event,
                        on_long_idle=self._save_last_frame,
                        restart=self.restart_event,
                        **(
                            {"recording_ready": self._recording_ready}
                            if self.settings.record_trace
                            else {}
                        ),
                        **(
                            {"selection_confirmed": self._selection_confirmed}
                            if any(e.manual_selection for e in self.settings.queue)
                            else {}
                        ),
                    )
                    with self.lock:
                        if self.phase not in ("complete", "complete-away", "time-limit"):
                            self.state = "Session ended"
                            events.emit(self.state)
                except Exception as exc:
                    with self.lock:
                        cancelled = (
                            isinstance(exc, Cancelled) and self.stop_event.is_set()
                        )
                        self.state = (
                            "Session ended"
                            if cancelled
                            else str(exc) or type(exc).__name__
                        )
                        self.failed = not cancelled
                        self._finish_startup()
                        events.emit(self.state, "info" if cancelled else "error")
        except Exception as exc:
            with self.lock:
                self.state = str(exc)
                self.failed = True
        finally:
            with self.lock:
                self._finish_startup()
            if self.events:
                self.log_error = self.events.error
                self.log_dropped = self.events.dropped
            self.events = None
            release()
            self.owner = False
            self.pause_event.clear()
            self._save_last_frame()

    def _recording_ready(self, recorder):
        with self.lock:
            self.recorder = recorder

    def _dispatch(self, command):
        if command == "status-text":
            with self.lock:
                if self.worker and self.worker.is_alive():
                    if self.stop_event.is_set():
                        return "Stopping"
                    if self.pause_event.is_set():
                        return "Paused"
                return self.state
        if command.startswith("queue-page/"):
            with self.lock:
                active = self.worker and self.worker.is_alive()
                settings = self.settings if active or not self.settings_for_start else self.settings_for_start()
            return queue_text(settings.queue, int(command.removeprefix("queue-page/")))
        if command.startswith("poll/"):
            _, revision, preview = command.split("/", 2)
            if preview:
                return self._status_with_preview(None if preview == "first" else preview, revision)
            return self._status(revision)
        if command.startswith("state-preview/"):
            return self._status_with_preview(command.removeprefix("state-preview/"))
        if command.startswith("selection/"):
            self._confirm_selection(command.removeprefix("selection/"))
            return True
        actions = {
            "state": self._status,
            "frame": lambda: self._snapshot() or b"",
            "preview": lambda: self._snapshot(PREVIEW_BOUNDS) or b"",
            "stop": self.stop_event.set,
            "pause": lambda: self._pause(True),
            "resume": lambda: self._pause(False),
            "restart-game": self._restart_game,
        }
        result = actions[command]()
        return True if result is None else result

    def confirm_selection(self, token):
        if not isinstance(token, str) or not re.fullmatch(r"[0-9a-f]{32}", token):
            raise ValueError("Invalid brawler confirmation")
        if self._remote("selection/" + token) is None:
            self._confirm_selection(token)

    def confirm_named_selection(self, name):
        pending = self.status()["selection"]
        if not pending:
            raise ValueError("No brawler is waiting for confirmation in the lobby")
        key = brawler_key(name) if isinstance(name, str) else ""
        if not key or key != brawler_key(pending["brawler"]):
            raise ValueError(
                f"Select {pending['brawler']} in the lobby and confirm that name"
            )
        self.confirm_selection(pending["id"])

    def _confirm_selection(self, token):
        with self.lock:
            pending = self._pending_selection()
            if not pending or pending["id"] != token:
                raise ValueError(
                    "That brawler selection is no longer waiting for confirmation"
                )
            self.confirmed_selection = token
            self.selection = None

    def _pending_selection(self):
        if (
            self.worker
            and self.worker.is_alive()
            and not self.pause_event.is_set()
            and not self.stop_event.is_set()
        ):
            return self.selection
        return None

    def _selection_confirmed(self, token):
        with self.lock:
            return self.confirmed_selection == token

    def pause(self, enabled):
        if self._remote("pause" if enabled else "resume") is None:
            self._pause(enabled)

    def _pause(self, enabled):
        with self.lock:
            if not self.worker or not self.worker.is_alive():
                raise ValueError("No active session")
            if self.stop_event.is_set():
                raise ValueError("The session is stopping")
            if enabled:
                self.pause_event.set()
            else:
                self.pause_event.clear()

    def stop(self):
        if self._remote("stop") is None:
            with self.lock:
                self.stop_event.set()

    def restart_game(self):
        if self._remote("restart-game") is None:
            self._restart_game()

    def _restart_game(self):
        with self.lock:
            if not self.worker or not self.worker.is_alive() or self.stop_event.is_set():
                raise ValueError("Start a session before restarting Brawl Stars.")
            self.restart_event.set()

    def request_close(self):
        self.closed.set()
        self.stop_event.set()

    def close(self):
        self.request_close()
        with self.lock:
            worker = self.worker
        if worker:
            worker.join()
