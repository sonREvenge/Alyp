import re
import tomllib
from threading import Event, Thread

from .bot_startup import BotConnectionError
from .control import Controller
from .settings import parse


class Bots:
    def __init__(self):
        self.jobs = {}
        self.profile = ""

    def current_settings(self):
        return parse(tomllib.loads(self.profile))

    def idle(self):
        return all(
            not worker.is_alive() and state["connection"] == "Stopped"
            for worker, _, state, _, _ in self.jobs.values()
        )

    def status(self):
        result = {}
        for name, (worker, stop, state, _, _) in self.jobs.items():
            running = worker.is_alive()
            result[name] = (
                "Stopping" if stop.is_set() and running else state["connection"]
            )
            if running and state["goals"]:
                result[name + "AlertsEnabled"] = True
            if running and state["failures"]:
                result[name + "FailureAlertsEnabled"] = True
            if running and state["report_minutes"]:
                result[name + "ReportMinutes"] = state["report_minutes"]
            if running:
                result[name + "Device"] = state["device"]
            if state["connection"] == "Connected":
                warning = " ".join(filter(None, (state["history_error"], state["alert"])))
                if warning:
                    result[name + "Alert"] = warning
        return result

    def start(self, name, serial, profile, config):
        if name == "discord":
            from .discord_control import serve
        elif name == "telegram":
            from .telegram_control import serve
        else:
            raise ValueError("Unknown bot platform.")
        if name in self.jobs and self.jobs[name][0].is_alive():
            raise ValueError("This bot is already running or stopping.")
        if not serial:
            raise ValueError("Select an Android device in Dashboard first.")
        fields = ("owner", "guild") if name == "discord" else ("owner",)
        if any(
            not re.fullmatch(r"[1-9][0-9]{0,19}", config.get(key, "")) for key in fields
        ):
            raise ValueError("Enter the numeric IDs shown in the settings.")
        if not re.fullmatch(r"[A-Za-z0-9_:.\-]{1,256}", config.get("token", "")):
            raise ValueError("Enter a valid bot token.")
        if name == "telegram" and not re.fullmatch(
            r"[0-9]+:[A-Za-z0-9_-]+", config["token"]
        ):
            raise ValueError("Enter the token provided by BotFather.")
        report_minutes = config.get("report_minutes", 0)
        if type(report_minutes) is not int or report_minutes not in (0, 5, 15, 30, 60):
            raise ValueError("Choose a supported report interval.")
        stop = Event()
        state = {
            "connection": "Connecting",
            "alert": "",
            "history_error": "",
            "goals": config.get("goal_alerts") is True,
            "failures": config.get("failure_alerts") is True,
            "report_minutes": report_minutes,
            "device": serial,
        }
        settings = parse(tomllib.loads(profile))
        self.profile = profile
        control = Controller(settings, serial, settings_for_start=self.current_settings)

        def ready():
            state["connection"] = "Connected"

        def reconnecting():
            state["connection"] = "Reconnecting"

        def report_alert(message):
            state["alert"] = message

        def history_unavailable(message):
            state["history_error"] = message
            state["goals"] = state["failures"] = False

        def run():
            try:
                serve(control, {
                    **config, "report_alert": report_alert, "history_unavailable": history_unavailable,
                    "reconnecting": reconnecting,
                }, stop, ready)
            except BotConnectionError as error:
                state["connection"] = str(error)
            except Exception:
                state["connection"] = (
                    "Connection failed. Check the token, permissions and network."
                )
            else:
                state["connection"] = "Stopped"
            finally:
                control.close()

        worker = Thread(target=run, daemon=True)
        self.jobs[name] = worker, stop, state, control.closed, control.stop_event
        worker.start()

    def stop(self, name):
        if name in self.jobs:
            _, stop, _, closed, session_stop = self.jobs[name]
            closed.set()
            stop.set()
            session_stop.set()

    def close(self):
        for name in self.jobs:
            self.stop(name)
        for worker, _, _, _, _ in self.jobs.values():
            worker.join(2)
