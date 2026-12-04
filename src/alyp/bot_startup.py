import sqlite3
from subprocess import SubprocessError

COMMAND_ERRORS = (OSError, ValueError, SubprocessError, sqlite3.Error)


class BotConnectionError(RuntimeError):
    pass


def command_error(error):
    if isinstance(error, sqlite3.Error):
        return "Alyp could not access local session storage. Check disk space and folder permissions."
    return str(error) or "The command could not be completed."


def startup_pending(control):
    return f"Starting Alyp on {control.serial}…"
