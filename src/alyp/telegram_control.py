import json
import os
import re
import sys
import time
from functools import partial
from http.client import HTTPException, HTTPSConnection
from threading import Event, Thread
from uuid import uuid4

from .bot_startup import COMMAND_ERRORS, BotConnectionError, command_error, startup_pending
from .session_alerts import configured_alerts

HELP = "/start\n/pause\n/resume\n/stop\n/status\n/image\n/queue [page]\n/confirm <brawler>\n/restart"


class ApiError(RuntimeError):
    def __init__(self, code, description, retry_after):
        super().__init__(f"Telegram ({code}): {description}")
        self.code = code
        self.retry_after = retry_after


class Telegram:
    def __init__(self, token, timeout=40):
        if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token):
            raise ValueError("Set ALYP_TELEGRAM_TOKEN to your bot token.")
        self.token = token
        self.timeout = timeout

    def call(self, method, data, photo=None):
        if photo is None:
            body = json.dumps(data).encode()
            mime = "application/json"
        else:
            boundary = uuid4().hex
            fields = "".join(
                f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{data[key]}\r\n'
                for key in ("chat_id", "caption") if key in data
            )
            header = (
                f'{fields}--{boundary}\r\nContent-Disposition: form-data; '
                'name="photo"; filename="alyp.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'
            ).encode()
            body = b"".join((header, photo, f"\r\n--{boundary}--\r\n".encode()))
            mime = f"multipart/form-data; boundary={boundary}"
        conn = HTTPSConnection("api.telegram.org", timeout=self.timeout)
        try:
            conn.request(
                "POST", f"/bot{self.token}/{method}", body, {"Content-Type": mime}
            )
            response = conn.getresponse()
            if response.status >= 500:
                raise ApiError(response.status, "Service unavailable", 2)
            try:
                result = json.load(response)
                if result["ok"] is True:
                    return result["result"]
                if result["ok"] is False and type(result["error_code"]) is int:
                    parameters = result.get("parameters")
                    retry_after = parameters.get("retry_after") if isinstance(parameters, dict) else None
                    raise ApiError(
                        result["error_code"],
                        result["description"],
                        retry_after if type(retry_after) is int and retry_after >= 0 else 1,
                    )
            except (ValueError, TypeError, KeyError):
                pass
            code = response.status if 400 <= response.status < 500 else 502
            raise ApiError(code, "Invalid response from Telegram", 2)
        finally:
            conn.close()


def handle(api, control, owner, message):
    chat = message.get("chat", {})
    sender = message.get("from", {}).get("id")
    if chat.get("type") != "private" or not sender or sender != chat.get("id"):
        return
    command, _, argument = message.get("text", "").strip().partition(" ")
    command = command.lower()
    if argument and command not in ("/confirm", "/queue"):
        return
    if command != "/id" and sender != owner:
        return
    startup = photo = None
    try:
        if command == "/id":
            reply = f"Your Telegram user ID is {sender}."
        elif command == "/help":
            reply = HELP
        elif command == "/image":
            photo = control.snapshot()
            reply = "No image available."
        elif command == "/queue":
            argument = argument.strip()
            reply = (
                "Use /queue followed by a page number."
                if argument and not re.fullmatch(r"[0-9]{1,9}", argument)
                else control.bot_text(int(argument or 1))
            )
        elif command == "/confirm":
            control.confirm_named_selection(argument)
            reply = "Brawler confirmed."
        elif command == "/restart":
            control.restart_game()
            reply = "Game restart requested. The queue will resume from the lobby."
        elif command == "/start":
            startup = control.start()
            if startup.done():
                reply = startup.result()
                startup = None
            else:
                reply = startup_pending(control)
        else:
            if command in ("/pause", "/resume"):
                control.pause(command == "/pause")
            elif command == "/stop":
                control.stop()
            elif command != "/status":
                return
            reply = control.bot_text()
    except COMMAND_ERRORS as exc:
        reply = command_error(exc)
        startup = None
    if photo:
        api.call("sendPhoto", {"chat_id": sender}, photo)
        return
    sent = api.call("sendMessage", {"chat_id": sender, "text": reply[:4000]})
    if startup is not None:
        return startup, sent["message_id"]


def report_startup(api, owner, stop, message_id, reply):
    payload = {"chat_id": owner, "message_id": message_id, "text": reply[:4000]}
    for attempt in range(2):
        if stop.is_set():
            return
        try:
            api.call("editMessageText", payload)
            return
        except ApiError as error:
            if error.code == 400:
                if stop.is_set() or "message is not modified" in str(error).lower():
                    return
                try:
                    api.call("sendMessage", {"chat_id": owner, "text": payload["text"]})
                except (ApiError, OSError, HTTPException):
                    pass
                return
            if error.code != 429 and error.code < 500:
                return
            delay = max(1, error.retry_after)
        except (OSError, HTTPException):
            delay = 1
        if attempt == 0 and stop.wait(delay):
            return


def startup_finished(api, owner, stop, message_id, startup):
    if stop.is_set():
        return
    Thread(
        target=report_startup, args=(api, owner, stop, message_id, startup.result()), daemon=True
    ).start()


def serve(control, config=None, stop=None, ready=lambda: None):
    api = Telegram(
        config["token"] if config else os.getenv("ALYP_TELEGRAM_TOKEN", ""),
        8 if stop else 40,
    )
    value = (config["owner"] if config else os.getenv("ALYP_TELEGRAM_USER", "")).strip()
    if value and (not value.isascii() or not value.isdecimal() or int(value) <= 0):
        raise ValueError("Set ALYP_TELEGRAM_USER to your numeric user ID.")
    owner = int(value) if value else None
    if owner is None:
        print(
            "Send /id in a private chat, set ALYP_TELEGRAM_USER and restart.",
            flush=True,
        )
    started = int(time.time())
    offset = 0
    delay = 1
    next_alert = 0.0
    needs_identity = stop is not None
    reconnecting = config.get("reconnecting") if config else None
    offline = False
    delivery_stop = stop if stop is not None else Event()
    try:
        alerts = configured_alerts(control, config) if stop and owner else None
        while not stop or not stop.is_set():
            if not needs_identity and alerts and time.monotonic() >= next_alert:
                pending = alerts.pending()
                next_alert = time.monotonic() + 2
                if pending and not stop.is_set():
                    try:
                        if len(pending) == 3:
                            api.call("sendPhoto", {"chat_id": owner, "caption": pending[1][:1024]}, pending[2])
                        else:
                            api.call("sendMessage", {"chat_id": owner, "text": pending[1]})
                    except ApiError as exc:
                        if exc.code in (400, 403, 404):
                            config["report_alert"](
                                "Session alerts stopped. Open the bot's private chat and send /help, then reconnect it."
                            )
                            alerts = None
                        else:
                            config["report_alert"](
                                "Session alert delivery failed. Retrying."
                            )
                            next_alert = time.monotonic() + max(15, exc.retry_after)
                    except (OSError, HTTPException):
                        config["report_alert"](
                            "Session alert delivery failed. Retrying."
                        )
                        next_alert = time.monotonic() + 15
                    else:
                        alerts.cursor = pending[0]
                        config["report_alert"]("")
            if stop and stop.is_set():
                break
            try:
                if needs_identity:
                    api.call("getMe", {})
                    ready()
                    offline = False
                    needs_identity = False
                    delay = 1
                    continue
                updates = api.call(
                    "getUpdates",
                    {
                        "offset": offset,
                        "timeout": 5 if stop else 25,
                        "allowed_updates": ["message"],
                    },
                )
                if offline:
                    ready()
                    offline = False
                for update in updates:
                    if stop and stop.is_set():
                        break
                    offset = update["update_id"] + 1
                    message = update.get("message", {})
                    if message.get("date", 0) >= started:
                        try:
                            startup = handle(api, control, owner, message)
                            if startup is not None:
                                future, message_id = startup
                                future.add_done_callback(partial(startup_finished, api, owner, delivery_stop, message_id))
                        except ApiError as exc:
                            if exc.code not in (400, 403, 404):
                                raise
                delay = 1
            except ApiError as exc:
                if exc.code == 401:
                    raise BotConnectionError("Telegram rejected the bot token.") from exc
                if exc.code == 409:
                    raise BotConnectionError(
                        "Telegram is receiving updates elsewhere. Stop the other bot instance or remove its webhook."
                    ) from exc
                if exc.code != 429 and exc.code < 500:
                    raise
                if reconnecting and exc.code >= 500 and not offline:
                    reconnecting()
                    offline = True
                (stop.wait if stop else time.sleep)(max(delay, exc.retry_after))
                delay = min(30, delay * 2)
            except (OSError, HTTPException):
                if reconnecting and not offline:
                    reconnecting()
                    offline = True
                print("Telegram connection lost. Retrying…", file=sys.stderr)
                (stop.wait if stop else time.sleep)(delay)
                delay = min(30, delay * 2)
    finally:
        delivery_stop.set()
        control.close()
