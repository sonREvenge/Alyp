import queue
import sqlite3
import threading
import time
from datetime import datetime, timezone
from uuid import uuid4

from .history import history_db


class EventWriter:
    def __init__(self, folder, serial, mode):
        self.folder, self.serial, self.mode = folder, serial, mode
        self.run = uuid4().hex
        self.queue = queue.Queue(maxsize=256)
        self.closing = threading.Event()
        self.error = None
        self.dropped = 0
        self.worker = threading.Thread(target=self._write, daemon=True)

    def emit(self, message, level="info"):
        record = (
            self.run,
            datetime.now(timezone.utc).isoformat(),
            self.serial,
            self.mode,
            level,
            str(message)[:4000],
        )
        try:
            self.queue.put_nowait(record)
        except queue.Full:
            self.dropped += 1

    def _write(self):
        db = None
        pending = []
        try:
            while not self.closing.is_set() or pending or not self.queue.empty():
                if not pending:
                    first = self.queue.get()
                    if first is None:
                        break
                    pending.append(first)
                self._fill_batch(pending)
                try:
                    if db is None:
                        db = history_db(self.folder)
                    with db:
                        db.executemany(
                            "INSERT INTO session_events(run,recorded,serial,mode,level,message) "
                            "VALUES(?,?,?,?,?,?)",
                            pending,
                        )
                        db.execute(
                            "DELETE FROM session_events WHERE id <= "
                            "(SELECT coalesce(max(id),0)-10000 FROM session_events)"
                        )
                    pending.clear()
                    self.error = None
                except (OSError, sqlite3.Error) as error:
                    self.error = str(error)
                    if db is not None:
                        db.close()
                        db = None
                    if self.closing.is_set():
                        self.dropped += len(pending)
                        while True:
                            try:
                                if self.queue.get_nowait() is not None:
                                    self.dropped += 1
                            except queue.Empty:
                                break
                        break
                    self.closing.wait(0.5)
        finally:
            if db is not None:
                db.close()

    def _fill_batch(self, pending):
        deadline = time.monotonic() + 1
        while len(pending) < 128:
            timeout = 0 if self.closing.is_set() else max(0, deadline - time.monotonic())
            try:
                record = self.queue.get(timeout=timeout)
            except queue.Empty:
                return
            if record is None:
                return
            pending.append(record)
            if not self.closing.is_set() and time.monotonic() >= deadline:
                return

    def __enter__(self):
        self.worker.start()
        return self

    def __exit__(self, *_):
        self.closing.set()
        try:
            self.queue.put_nowait(None)
        except queue.Full:
            pass
        self.worker.join(6)


def event_rows(db, search="", level="all", limit=200):
    return event_cursor(db, search, level, limit).fetchall()


def event_cursor(db, search="", level="all", limit=200, *, before=None, include_id=False):
    if not isinstance(search, str) or len(search) > 200 or level not in ("all", "info", "error"):
        raise ValueError("Invalid event filter")
    if type(limit) is not int or not 1 <= limit <= 10000:
        raise ValueError("Invalid event limit")
    clauses, values = [], []
    if before is not None:
        if type(before) is not int or not 1 <= before <= 2**63 - 1:
            raise ValueError("Invalid event cursor")
        clauses.append("id < ?")
        values.append(before)
    if search.strip():
        db.create_function("casefold", 1, lambda value: value.casefold(), deterministic=True)
        clauses.append("instr(casefold(coalesce(message,'')),?) > 0")
        values.append(search.strip().casefold())
    if level != "all":
        clauses.append("level=?")
        values.append(level)
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    return db.execute(
        "SELECT recorded,serial,mode,level,message,run"
        + (",id" if include_id else "")
        + " FROM session_events"
        + where
        + " ORDER BY id DESC LIMIT ?",
        [*values, limit],
    )
