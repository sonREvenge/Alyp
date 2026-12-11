import base64
import csv
import json
import sys
import tomllib
from contextlib import closing
from io import StringIO
from pathlib import Path

from .adb import connect_with_states, device_choices, device_states, discover_devices
from .calibration import calibrated, save
from .history import PYLA_MATCH_FIELDS, data_folder, history_db, import_pyla_history, recordings_dir
from .history_queries import history_page, history_snapshot, trophy_history
from .events import event_cursor, event_rows
from .files import output_file
from .settings import Settings, import_pyla_queue, parse


def csv_cell(value):
    if isinstance(value, str) and (
        value.startswith(("\t", "\r", "\n"))
        or value.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠"))
    ):
        return "'" + value
    return value


def write_history(db, stream):
    first, last = db.execute(
        "SELECT (SELECT min(id) FROM matches), (SELECT max(id) FROM matches)"
    ).fetchone()
    has_pyla_details = bool(db.execute(
        "SELECT 1 FROM pyla_match_details WHERE details IS NOT NULL AND match_id BETWEEN ? AND ? LIMIT 1",
        (first, last),
    ).fetchone())
    header = ["ended", "brawler", "outcome", "seconds", "mode", "game_mode"]
    fields = "id,ended,brawler,outcome,seconds,mode,game_mode"
    source = "matches"
    if db.execute("SELECT 1 FROM match_trophies WHERE match_id BETWEEN ? AND ? LIMIT 1", (first, last)).fetchone():
        header.extend(("trophies_before", "trophies_after", "trophy_change"))
        fields += ",trophies_before,trophies_after,trophies_after-trophies_before"
        source += " LEFT JOIN match_trophies ON match_trophies.match_id=matches.id"
    if has_pyla_details:
        header.extend(field if field.startswith("pyla_") else f"pyla_{field}" for field in PYLA_MATCH_FIELDS)
        fields += ",details"
        source += " LEFT JOIN pyla_match_details ON pyla_match_details.match_id=matches.id"
    csv.writer(stream).writerow(header)
    batch = StringIO(newline="")
    writer = csv.writer(batch)
    while first is not None and first <= last:
        with closing(db.execute(
            f"SELECT {fields} FROM {source} WHERE id BETWEEN ? AND ? ORDER BY id LIMIT 512",
            (first, last),
        )) as rows:
            for row in rows:
                first = row[0] + 1
                values = row[1:]
                if has_pyla_details:
                    details = json.loads(row[-1]) if row[-1] is not None else {}
                    values = (*row[1:-1], *(details.get(field) for field in PYLA_MATCH_FIELDS))
                writer.writerow(csv_cell(value) for value in values)
        if not batch.tell():
            break
        stream.write(batch.getvalue())
        batch.seek(0)
        batch.truncate()


def write_logs(db, stream):
    fields = ("time", "device", "mode", "level", "message", "run")
    db.execute(
        "CREATE TEMP TABLE log_export AS SELECT recorded,serial,mode,level,message,run "
        "FROM session_events ORDER BY id DESC LIMIT 10000"
    )
    try:
        stream.write("[")
        with closing(db.execute("SELECT * FROM temp.log_export ORDER BY rowid")) as rows:
            for index, row in enumerate(rows):
                stream.write(",\n" if index else "\n")
                stream.write(json.dumps(dict(zip(fields, row)), ensure_ascii=False))
        stream.write("\n]\n")
    finally:
        db.execute("DROP TABLE temp.log_export")


class DesktopSession:
    def __init__(self):
        self.control = None
        self.bots = None

    def dispatch(self, request):
        command = request["cmd"]
        if command == "completedSession":
            if self.bots and not self.bots.idle():
                return None
            return self.control.completed_session() if self.control else {}
        if command == "inferenceDevices":
            from .inference_runtime import PROVIDERS, available_providers

            installed = available_providers()
            return [key for key, name in PROVIDERS.items() if name in installed]
        if command == "importPylaQueue":
            return import_pyla_queue(Path(request["path"]))
        if command == "importPylaStyle":
            from .pyla_style import read_style

            return read_style(Path(request["path"]))
        if command == "importPylaHistory":
            with closing(history_db()) as db:
                return import_pyla_history(db, Path(request["path"]))
        if command in ("bots", "botStart", "botStop", "botProfile"):
            if self.bots is None:
                from .bots import Bots

                self.bots = Bots()
            if command == "botProfile":
                self.bots.profile = request["profile"]
                return True
            if command == "botStart":
                self.bots.start(
                    request["platform"],
                    request["serial"],
                    request["profile"],
                    request["config"],
                )
            elif command == "botStop":
                self.bots.stop(request["platform"])
            return self.bots.status()
        if command == "devices":
            if request.get("discover") is False:
                return device_choices(device_states(timeout=2), request.get("serial"))
            return discover_devices(request.get("serial"), settle=not request.get("background"))
        if command == "connect":
            _, states = connect_with_states(request["address"])
            return device_choices(states, request["address"])
        if command in ("exportHistory", "exportLogs"):
            with closing(history_db()) as db:
                if "path" in request:
                    export = write_history if command == "exportHistory" else write_logs
                    with (
                        output_file(request["path"]) as temporary,
                        temporary.open("w", encoding="utf8", newline="") as stream,
                    ):
                        export(db, stream)
                    return True
                if command == "exportLogs":
                    return event_rows(db, limit=10000)
                output = StringIO(newline="")
                write_history(db, output)
                return output.getvalue()
        if command == "historyPage":
            with closing(history_db()) as db:
                return history_page(db, request)
        if command == "trophyHistory":
            with closing(history_db()) as db:
                return trophy_history(db, request.get("brawler"), request.get("account"), request.get("through"), request.get("snapshot"))
        if command == "events":
            with closing(history_db()) as db, history_snapshot(db):
                search, level = request.get("search", ""), request.get("level", "all")
                if "revision" not in request:
                    return event_rows(db, search, level)
                latest = db.execute("SELECT coalesce(max(id),0) FROM session_events").fetchone()[0]
                if latest == request["revision"]:
                    return {"revision": latest}
                if "before" in request:
                    rows = event_cursor(db, search, level, 201, before=request["before"], include_id=True).fetchall()
                    return {
                        "revision": latest,
                        "older": rows[199][-1] if len(rows) > 200 else None,
                        "rows": rows[:200] if request.get("include_id") else [row[:-1] for row in rows[:200]],
                    }
                return {"revision": latest, "rows": event_rows(db, search, level)}
        if command == "dataDirectory":
            directory = data_folder()
            directory.mkdir(parents=True, exist_ok=True)
            return str(directory)
        if command == "recordingsDirectory":
            directory = recordings_dir()
            directory.mkdir(parents=True, exist_ok=True)
            return str(directory)
        if command == "start" and request.get("observe"):
            raise ValueError("Observation mode has been removed.")
        if command in ("start", "save", "calibrate"):
            settings = parse(tomllib.loads(request["profile"]))
            if command == "calibrate":
                settings = calibrated(settings, request["points"])
            if command != "start":
                path = Path(request["path"]) if command == "save" or request.get("path") else None
                return save(settings, path)
            from .control import Controller

            serial = request["serial"] or None
            if self.control:
                same_session = self.control.owner or not serial or self.control.serial == serial
                if same_session and self.control.status()["active"]:
                    raise ValueError("A session is already running")
                self.control.close()
            self.control = Controller(settings, serial)
            if not self.control.status()["active"]:
                self.control.start()
        if (
            command == "state"
            and request.get("serial")
            and (self.control is None or self.control.serial != request["serial"])
        ):
            from .control import Controller

            if self.control is None:
                self.control = Controller(Settings(), request["serial"])
            elif not self.control.owner or not self.control.status()["active"]:
                self.control.close()
                self.control = Controller(Settings(), request["serial"])
        if self.control is None:
            raise ValueError("No open session")
        if command == "pause":
            self.control.pause(request["enabled"])
        elif command == "confirmSelection":
            self.control.confirm_selection(request.get("id"))
        elif command == "stop":
            self.control.stop()
        elif command not in ("start", "state"):
            raise ValueError("Unknown command")
        if command == "state" and request.get("queue_revision") is not None:
            return self.control.poll(request["queue_revision"], request.get("preview"), request.get("cursor"))
        if request.get("preview") and "cursor" in request:
            return self.control.status_with_preview(request["cursor"])
        status = self.control.status()
        if (
            request.get("preview")
            and status["frame_id"] != request.get("frame")
            and status["ms"] is not None
        ):
            jpeg = self.control.snapshot(preview=status.get("compact_preview") is True)
            if jpeg:
                status["image"] = base64.b64encode(jpeg).decode("ascii")
        return status

    def close(self):
        if self.bots:
            self.bots.close()
        if self.control:
            self.control.close()


def encode_reply(session, line):
    try:
        reply = {"ok": session.dispatch(json.loads(line))}
    except Exception as exc:
        reply = {"error": str(exc)}
    return json.dumps(reply, ensure_ascii=True).encode()


def serve():
    session = DesktopSession()
    try:
        for line in sys.stdin.buffer:
            sys.stdout.buffer.write(encode_reply(session, line))
            sys.stdout.buffer.write(b"\n")
            sys.stdout.buffer.flush()
    finally:
        session.close()
