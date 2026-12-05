import csv
import hashlib
import json
import os
import sqlite3
import sys
from collections import deque
from contextlib import closing, contextmanager
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from .history_queries import (
    MATCH_TIME_SQL,
    RECORDED_MODES,
    WIN_OUTCOMES,
    history_page as history_page,
    history_snapshot as history_snapshot,
    trophy_history as trophy_history,
)
from .settings import DEFAULT_ABILITIES, TRIO_SHOWDOWN, brawler_key

PYLA_MATCH_FIELDS = (
    "current_trophies", "trophy_delta", "new_winstreak", "playstyle_hash", "playstyle_name",
    "playstyle_gamemodes", "playstyle_brawlers", "pyla_version", "power_level",
)
PYLA_NUMERIC_FIELDS = {"current_trophies", "trophy_delta", "new_winstreak", "power_level"}


def data_folder():
    if getattr(sys, "frozen", False):
        installation = Path(sys.executable).parent
        if sys.platform == "darwin" and installation.parts[-3:] == ("Contents", "Resources", "engine"):
            installation = installation.parents[3]
        portable = installation / "Alyp-data"
        storage = os.environ.get("ALYP_DESKTOP_STORAGE")
        if storage == "portable" or (storage != "local" and portable.is_dir()):
            return portable / "history"
    return user_data_folder()


def user_data_folder():
    root = (
        os.environ.get("LOCALAPPDATA")
        if os.name == "nt"
        else os.environ.get("XDG_DATA_HOME")
    )
    return Path(root or Path.home() / ".local/share") / "Alyp"


def recordings_dir(folder=None):
    return (folder or data_folder()) / "recordings"


def history_db(folder=None):
    folder = folder or data_folder()
    folder.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(folder / "matches.sqlite3", timeout=5)
    try:
        if db.execute("PRAGMA user_version").fetchone()[0] < 10:
            with db:
                db.execute("BEGIN IMMEDIATE")
                version = db.execute("PRAGMA user_version").fetchone()[0]
                if version == 0:
                    initialize_history(db)
                if version < 2:
                    db.execute("CREATE INDEX IF NOT EXISTS matches_brawler ON matches (brawler)")
                if version < 3:
                    db.execute("CREATE INDEX IF NOT EXISTS matches_run ON matches (run)")
                if version < 4:
                    db.execute(
                        f"CREATE INDEX IF NOT EXISTS matches_time ON matches ({MATCH_TIME_SQL} DESC, id DESC)"
                    )
                if version < 6:
                    db.execute(
                        "CREATE INDEX IF NOT EXISTS session_errors_latest "
                        "ON session_events (id DESC) WHERE level='error'"
                    )
                if version < 7:
                    if not any(
                        column[1] == "queue_hash" and column[5]
                        for column in db.execute("PRAGMA table_info(queue_progress)")
                    ):
                        db.execute("ALTER TABLE queue_progress RENAME TO previous_queue_progress")
                        create_queue_progress(db)
                        db.execute("INSERT INTO queue_progress SELECT * FROM previous_queue_progress")
                        db.execute("DROP TABLE previous_queue_progress")
                if version < 8:
                    add_game_mode(db)
                    db.execute(
                        "UPDATE matches SET game_mode=? WHERE game_mode IS NULL "
                        "AND outcome IN ('trio-rank-1','trio-rank-2','trio-rank-3','trio-rank-4')",
                        (TRIO_SHOWDOWN,),
                    )
                    db.execute(
                        "CREATE INDEX IF NOT EXISTS matches_game_mode ON matches(game_mode, id) "
                        "WHERE game_mode IS NOT NULL"
                    )
                if version < 9:
                    if version:
                        create_pyla_imports(db)
                if version < 10:
                    create_match_trophies(db)
                    db.execute("PRAGMA user_version=10")
        import_legacy_history(db, folder)
        return db
    except BaseException:
        db.close()
        raise


def create_queue_progress(db):
    db.execute(
        "CREATE TABLE IF NOT EXISTS queue_progress (serial TEXT, tag TEXT, package TEXT, "
        "queue_hash TEXT NOT NULL, position INTEGER NOT NULL, matches INTEGER NOT NULL, "
        "wins INTEGER NOT NULL, PRIMARY KEY(serial,tag,package,queue_hash))"
    )


def add_game_mode(db):
    if not any(column[1] == "game_mode" for column in db.execute("PRAGMA table_info(matches)")):
        db.execute("ALTER TABLE matches ADD COLUMN game_mode TEXT")


def create_pyla_imports(db):
    db.execute("CREATE TABLE IF NOT EXISTS pyla_imports (fingerprint TEXT PRIMARY KEY)")
    db.execute(
        "CREATE TABLE IF NOT EXISTS pyla_match_details ("
        "fingerprint TEXT PRIMARY KEY, match_id INTEGER NOT NULL UNIQUE, details TEXT)"
    )


def create_match_trophies(db):
    db.execute(
        "CREATE TABLE IF NOT EXISTS match_trophies ("
        "match_id INTEGER PRIMARY KEY, trophies_before INTEGER NOT NULL, trophies_after INTEGER)"
    )


def initialize_history(db):
    db.execute(
        "CREATE TABLE IF NOT EXISTS matches (id INTEGER PRIMARY KEY, ended TEXT, brawler TEXT, "
        "outcome TEXT, seconds REAL, mode TEXT NOT NULL DEFAULT 'legacy', run TEXT)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS session_events "
        "(id INTEGER PRIMARY KEY, run TEXT, recorded TEXT, serial TEXT, mode TEXT, level TEXT, message TEXT)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS session_errors_device ON session_events (serial, id) WHERE level='error'"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS completed_goals "
        "(id INTEGER PRIMARY KEY AUTOINCREMENT, serial TEXT NOT NULL, brawler TEXT NOT NULL, "
        "metric TEXT NOT NULL, target INTEGER NOT NULL, queue_complete INTEGER NOT NULL)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS completed_goals_device ON completed_goals (serial, id)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS run_accounts (run TEXT PRIMARY KEY, tag TEXT NOT NULL)"
    )
    create_queue_progress(db)
    create_pyla_imports(db)
    create_match_trophies(db)
    columns = {row[1] for row in db.execute("PRAGMA table_info(matches)")}
    if "mode" not in columns:
        db.execute(
            "ALTER TABLE matches ADD COLUMN mode TEXT NOT NULL DEFAULT 'legacy'"
        )
    if "run" not in columns:
        db.execute("ALTER TABLE matches ADD COLUMN run TEXT")
    add_game_mode(db)


def import_legacy_history(db, folder):
    legacy = Path(".alyp/matches.sqlite3")
    import_legacy = (
        legacy.is_file()
        and folder == data_folder()
        and legacy.resolve() != (folder / "matches.sqlite3").resolve()
    )
    if not import_legacy:
        return
    legacy = legacy.resolve()
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='imports'").fetchone():
        cursor = db.execute(
            "SELECT last_id FROM imports WHERE source=?", (str(legacy),)
        ).fetchone()
        if cursor:
            with closing(sqlite3.connect(legacy.as_uri() + "?mode=ro", uri=True)) as source:
                pending = source.execute(
                    "SELECT 1 FROM matches WHERE id>? LIMIT 1", cursor
                ).fetchone()
            if not pending:
                return
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute(
            "CREATE TABLE IF NOT EXISTS imports (source TEXT PRIMARY KEY, last_id INTEGER)"
        )
        previous = db.execute(
            "SELECT last_id FROM imports WHERE source=?", (str(legacy),)
        ).fetchone()
        source = sqlite3.connect(legacy.as_uri() + "?mode=ro", uri=True)
        try:
            last_id = previous[0] if previous else 0
            for row in source.execute(
                "SELECT id,ended,brawler,outcome,seconds FROM matches WHERE id>? ORDER BY id",
                (last_id,),
            ):
                last_id = row[0]
                db.execute(
                    "INSERT INTO matches(ended,brawler,outcome,seconds) VALUES(?,?,?,?)",
                    row[1:],
                )
            db.execute(
                "INSERT OR REPLACE INTO imports VALUES(?,?)", (str(legacy), last_id)
            )
        finally:
            source.close()


def pyla_match_details(row):
    details = {}
    for field in PYLA_MATCH_FIELDS:
        value = (row.get(field) or "").strip()
        if not value:
            continue
        if field in PYLA_NUMERIC_FIELDS and len(value) <= 12:
            try:
                value = int(value)
            except ValueError:
                pass
        details[field] = value
    return details


def unlinked_pyla_match(db, ended, name, outcome):
    candidates = db.execute(
        "SELECT id FROM matches WHERE ended=? AND brawler=? AND outcome=? "
        "AND mode='legacy' AND run IS NULL AND NOT EXISTS "
        "(SELECT 1 FROM pyla_match_details WHERE match_id=matches.id) LIMIT 2",
        (ended, name, outcome),
    ).fetchall()
    return candidates[0][0] if len(candidates) == 1 else None


def pyla_fingerprint(db, timestamp, ended, name, outcome):
    key = brawler_key(name)
    def fingerprint(stamp):
        return hashlib.sha256(json.dumps([stamp, key, outcome]).encode()).hexdigest()

    original = fingerprint(timestamp.isoformat())
    if db.execute("SELECT 1 FROM pyla_imports WHERE fingerprint=?", (original,)).fetchone():
        return original
    candidates = db.execute(
        "SELECT fingerprint,brawler FROM matches JOIN pyla_match_details ON match_id=matches.id "
        f"WHERE {MATCH_TIME_SQL}=julianday(?) AND ended=? AND outcome=?",
        (ended, ended, outcome),
    )
    for saved, brawler in candidates:
        if brawler_key(brawler) == key:
            return saved
    return fingerprint(ended) if timestamp.tzinfo is not None else original


def import_pyla_history(db, path):
    outcomes = {"victory": "win", "defeat": "loss", "draw": "draw"}
    imported = updated = 0
    try:
        with path.open(encoding="utf-8-sig", newline="") as stream, db:
            rows = csv.DictReader(stream, strict=True)
            if not {"date_time", "brawler_name", "result"}.issubset(rows.fieldnames or ()):
                raise ValueError("Choose a Pyla match_history.csv file.")
            db.execute("BEGIN IMMEDIATE")
            for row in rows:
                if not any(row.values()):
                    continue
                try:
                    timestamp = datetime.fromisoformat(row["date_time"].strip())
                    ended = timestamp.astimezone(timezone.utc).isoformat()
                    name = row["brawler_name"].strip()
                    if not name or len(name) > 80:
                        raise ValueError()
                    outcome = outcomes[row["result"].strip().lower()]
                except (AttributeError, KeyError, OSError, OverflowError, ValueError):
                    raise ValueError(f"Invalid Pyla match on line {rows.line_num}.") from None
                fingerprint = pyla_fingerprint(db, timestamp, ended, name, outcome)
                details = pyla_match_details(row)
                inserted = db.execute("INSERT OR IGNORE INTO pyla_imports VALUES (?)", (fingerprint,))
                if inserted.rowcount:
                    match_id = db.execute(
                        "INSERT INTO matches(ended,brawler,outcome) VALUES (?,?,?)",
                        (ended, name, outcome),
                    ).lastrowid
                    db.execute(
                        "INSERT INTO pyla_match_details(fingerprint,match_id,details) VALUES (?,?,?)",
                        (fingerprint, match_id, json.dumps(details) if details else None),
                    )
                    imported += 1
                elif details:
                    existing = db.execute(
                        "SELECT match_id,details FROM pyla_match_details WHERE fingerprint=?", (fingerprint,)
                    ).fetchone()
                    if existing is None:
                        match_id = unlinked_pyla_match(db, ended, name, outcome)
                        saved = None
                    else:
                        match_id, saved = existing
                    previous = json.loads(saved) if saved else {}
                    merged = {**previous, **details}
                    if match_id is not None and merged != previous:
                        db.execute(
                            "INSERT INTO pyla_match_details(fingerprint,match_id,details) VALUES (?,?,?) "
                            "ON CONFLICT(fingerprint) DO UPDATE SET details=excluded.details",
                            (fingerprint, match_id, json.dumps(merged)),
                        )
                        updated += 1
    except (UnicodeDecodeError, csv.Error) as error:
        raise ValueError("This file is not a valid Pyla match history.") from error
    return {"imported": imported, "updated": updated}


class Matches:
    def __init__(self, entries, db, *, serial=None, player_tag="", resume=False, package="", game_mode="auto"):
        self.serial = serial if isinstance(serial, str) else None
        self.brawler = ""
        self.entries, self.db = entries, db
        self.trio_scoring = game_mode == TRIO_SHOWDOWN
        self.index = self.count = 0
        self.wins = 0
        self.start = None
        self.match_mode = None
        self.run_id = uuid4().hex
        self.pending_account = player_tag if self.serial else ""
        self.trophies = None
        self.trophy_recorded = False
        self.lobby_trophies = None
        self.match_trophies_before = None
        self.pending_trophies = None
        self.goals = deque(maxlen=32)
        self.checkpoint = None
        if self.serial:
            scope = self.serial, player_tag, package
            with db:
                if resume:
                    digest = self._target_hash(normalize=True)
                    self.checkpoint = (*scope, digest)
                    self._restore_progress()
                elif db.execute(
                    "SELECT 1 FROM queue_progress WHERE serial=? AND tag=? AND package=? LIMIT 1", scope
                ).fetchone():
                    db.execute("DELETE FROM queue_progress WHERE serial=? AND tag=? AND package=?", scope)

    def _restore_progress(self):
        *scope, digest = self.checkpoint
        query = (
            "SELECT queue_hash,position,matches,wins FROM queue_progress "
            "WHERE serial=? AND tag=? AND package=? AND queue_hash"
        )
        saved = self.db.execute(query + "=?", self.checkpoint).fetchone()
        if saved is None:
            old_targets = self._target_hash(normalize=False)
            rows = [asdict(entry) | {TRIO_SHOWDOWN: self.trio_scoring} for entry in self.entries]
            old_profile = hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest()
            for row in rows:
                if row["abilities"] == DEFAULT_ABILITIES:
                    row["abilities"] = ()
            older_profile = hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest()
            saved = self.db.execute(
                query + " IN (?,?,?) ORDER BY queue_hash=? DESC, queue_hash=? DESC LIMIT 1",
                (*scope, old_targets, old_profile, older_profile, old_targets, old_profile),
            ).fetchone()
        if saved is None:
            return
        if 0 <= saved[1] < len(self.entries):
            self.index, self.count, self.wins = saved[1:]
        if saved[0] != digest:
            self.db.execute(
                "DELETE FROM queue_progress WHERE serial=? AND tag=? AND package=? AND queue_hash=?",
                (*scope, saved[0]),
            )
            self._save_progress(self.index, self.count, self.wins)

    def _target_hash(self, *, normalize):
        targets = [
            (brawler_key(entry.brawler) if normalize else entry.brawler,
             entry.matches, entry.wins, entry.trophies, self.trio_scoring)
            for entry in self.entries
        ]
        prefix = "brawlers:" if normalize else "targets:"
        return prefix + hashlib.sha256(json.dumps(targets).encode()).hexdigest()

    def _save_progress(self, index, count, wins):
        if self.checkpoint is None:
            return
        if index == len(self.entries):
            self.db.execute(
                "DELETE FROM queue_progress WHERE serial=? AND tag=? AND package=? AND queue_hash=?",
                self.checkpoint,
            )
        else:
            self.db.execute(
                "INSERT OR REPLACE INTO queue_progress VALUES (?,?,?,?,?,?,?)",
                (*self.checkpoint, index, count, wins),
            )

    @property
    def entry(self):
        return self.entries[self.index]

    @property
    def complete(self):
        return self.index == len(self.entries)

    @property
    def playing_requested_brawler(self):
        return not self.entry.brawler or brawler_key(self.entry.brawler) == brawler_key(self.brawler)

    def battle(self, now, brawler=None, *, game_mode=None):
        if self.start is None:
            self.start = now
            self.brawler = brawler or ""
            self.match_mode = game_mode if game_mode in RECORDED_MODES else None
            self.trophy_recorded = False
            baseline = self.lobby_trophies
            self.match_trophies_before = baseline[1] if baseline and baseline[0] == brawler_key(self.brawler) else None
            self.lobby_trophies = self.pending_trophies = None

    def discard_battle(self):
        self.start = None
        self.brawler = ""
        self.match_mode = None
        self.trophy_recorded = False
        self.lobby_trophies = self.match_trophies_before = self.pending_trophies = None

    @contextmanager
    def _history_write(self):
        with self.db:
            if self.pending_account:
                self.db.execute("INSERT INTO run_accounts VALUES (?,?)", (self.run_id, self.pending_account))
            yield
        self.pending_account = ""

    def record_trophies(self, value, *, check_goal=False):
        reached = check_goal and self.entry.trophies and value >= self.entry.trophies
        changed = not self.trophy_recorded or value != self.trophies
        if not changed and not reached:
            return False
        if reached:
            with self.db:
                goal = self._write_goal("trophies")
            return self._complete_goal(goal)
        self.trophies = value
        self.trophy_recorded = True
        if self.entry.brawler:
            self.lobby_trophies = brawler_key(self.entry.brawler), value
        return False

    def confirm_trophies_after_match(self, value):
        match_id, name = self.pending_trophies
        with self.db:
            self.db.execute("UPDATE match_trophies SET trophies_after=? WHERE match_id=?", (value, match_id))
        self.lobby_trophies = brawler_key(name), value
        if not self.complete and brawler_key(self.entry.brawler) == self.lobby_trophies[0]:
            self.trophies = value
            self.trophy_recorded = True
        self.pending_trophies = None

    def finish(self, outcome, now, *, game_mode=None):
        if self.start is None:
            return False
        count, wins = self.count, self.wins
        goal = None
        recorded = game_mode if game_mode in RECORDED_MODES else self.match_mode
        with self._history_write():
            match_id = self.db.execute(
                "INSERT INTO matches (ended,brawler,outcome,seconds,mode,run,game_mode) VALUES (?,?,?,?,?,?,?)",
                (
                    datetime.now(timezone.utc).isoformat(),
                    self.brawler,
                    outcome,
                    now - self.start,
                    "play",
                    self.run_id,
                    recorded,
                ),
            ).lastrowid
            if self.match_trophies_before is not None:
                self.db.execute(
                    "INSERT INTO match_trophies(match_id,trophies_before) VALUES (?,?)",
                    (match_id, self.match_trophies_before),
                )
            if self.playing_requested_brawler:
                count += 1
                wins += outcome in WIN_OUTCOMES
                if self.entry.wins and wins >= self.entry.wins:
                    goal = self._write_goal("wins")
                elif self.entry.matches and count >= self.entry.matches:
                    goal = self._write_goal("matches")
                else:
                    self._save_progress(self.index, count, wins)
        self.start = None
        if self.match_trophies_before is not None:
            self.pending_trophies = match_id, self.brawler
        self.match_trophies_before = None
        if goal:
            return self._complete_goal(goal)
        self.count, self.wins = count, wins
        return False

    def _write_goal(self, metric):
        target = getattr(self.entry, metric)
        complete = self.index + 1 == len(self.entries)
        if self.serial:
            event = self.db.execute(
                "INSERT INTO completed_goals(serial,brawler,metric,target,queue_complete) VALUES (?,?,?,?,?)",
                (self.serial, self.entry.brawler, metric, target, complete),
            )
            self.db.execute(
                "DELETE FROM completed_goals WHERE id <= ?",
                (event.lastrowid - 2000,),
            )
        self._save_progress(self.index + 1, 0, 0)
        return {
            "id": f"{self.run_id}:{self.index}",
            "brawler": self.entry.brawler,
            "metric": metric,
            "target": target,
        }

    def _complete_goal(self, goal):
        self.goals.append(goal)
        self.wins = self.count = 0
        self.trophies = None
        self.trophy_recorded = False
        self.index += 1
        return self.complete
