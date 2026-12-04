import sqlite3
import time
from contextlib import closing

from .bot_startup import COMMAND_ERRORS
from .history import history_db


class SessionAlerts:
    def __init__(self, folder, serial, *, goals=True, failures=False, control=None, report_minutes=0):
        self.serial = serial
        self.goals = goals
        self.failures = failures
        self.control = control
        self.report_interval = report_minutes * 60
        self.report_at = time.monotonic() + self.report_interval
        goal_id = failure_id = 0
        if goals or failures:
            self.path = (folder / "matches.sqlite3").resolve().as_uri() + "?mode=ro"
            with closing(history_db(folder)) as db:
                if goals:
                    goal_id = db.execute(
                        "SELECT coalesce(max(id), 0) FROM completed_goals WHERE serial=?", (serial,)
                    ).fetchone()[0]
                if failures:
                    failure_id = db.execute(
                        "SELECT coalesce(max(id), 0) FROM session_events WHERE serial=? AND level='error'", (serial,)
                    ).fetchone()[0]
        self.cursor = (goal_id, failure_id, 0) if self.report_interval else (goal_id, failure_id)
        self._pending = None

    def pending(self):
        if self._pending is not None:
            if self._pending[0] != self.cursor:
                return self._pending
            self._pending = None
        goal_id, failure_id = self.cursor[:2]
        goals, failures = [], []
        try:
            if self.goals or self.failures:
                with closing(sqlite3.connect(self.path, uri=True, timeout=0.25)) as db:
                    if self.goals:
                        goals = db.execute(
                            "SELECT id,brawler,metric,target,queue_complete FROM completed_goals "
                            "WHERE serial=? AND id>? ORDER BY id LIMIT 8",
                            (self.serial, goal_id),
                        ).fetchall()
                    if self.failures:
                        failures = db.execute(
                            "SELECT id FROM session_events "
                            "WHERE serial=? AND level='error' AND id>? ORDER BY id LIMIT 8",
                            (self.serial, failure_id),
                        ).fetchall()
        except sqlite3.OperationalError:
            pass
        messages = [
            f"{brawler or 'Current brawler'} reached {target} {metric}."
            + (" Queue complete." if complete else "")
            for _, brawler, metric, target, complete in goals
        ]
        messages.extend(
            "Session ended with an error. Open Logs in Alyp for details."
            for _ in failures
        )
        cursor = (
            goals[-1][0] if goals else goal_id,
            failures[-1][0] if failures else failure_id,
        )
        image = None
        if self.report_interval:
            report = self.cursor[2]
            now = time.monotonic()
            if now >= self.report_at:
                self.report_at = now + self.report_interval
                try:
                    status = self.control.status()
                    if status["active"] and not status.get("failed"):
                        report += 1
                        phase = status.get("phase")
                        state = phase.capitalize() if phase in ("paused", "stopping") else status["state"]
                        messages.extend(value for value in (state, status.get("progress")) if value)
                        if status.get("frame_live"):
                            image = self.control.snapshot(preview=True)
                except COMMAND_ERRORS:
                    pass
            cursor += (report,)
        if not messages:
            return None
        self._pending = (cursor, "\n".join(messages), image) if image else (cursor, "\n".join(messages))
        return self._pending


def configured_alerts(control, config):
    if config:
        goals = config.get("goal_alerts") is True
        failures = config.get("failure_alerts") is True
        report_minutes = config.get("report_minutes", 0)
        if goals or failures or report_minutes:
            try:
                return SessionAlerts(
                    control.folder, control.serial, goals=goals, failures=failures,
                    control=control, report_minutes=report_minutes,
                )
            except (OSError, sqlite3.Error):
                report = config.get("history_unavailable") or config.get("report_alert")
                if report:
                    report("Could not open session history. Reconnect the bot to retry session alerts.")
                if report_minutes:
                    return SessionAlerts(
                        control.folder, control.serial, goals=False, control=control, report_minutes=report_minutes,
                    )
    return None
