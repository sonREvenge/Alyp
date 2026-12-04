import hashlib
import json
import secrets
import sqlite3
import threading
from contextlib import ExitStack, closing
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .files import output_file


class SessionHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if not secrets.compare_digest(
            self.headers.get("Authorization", ""), self.server.authorization
        ):
            self.send_error(403)
            return
        try:
            result = self.server.dispatch(self.path[1:])
            data = result if isinstance(result, bytes) else json.dumps(result).encode()
            status = 200
        except (KeyError, ValueError) as exc:
            data, status = str(exc).encode(), 409
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Endpoint:
    def __init__(self, folder, serial, *, boot=None):
        self.serial = serial
        directory = folder / "sessions"
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        if boot is None:
            key = hashlib.sha256(serial.encode()).hexdigest()
        else:
            port, identifier = boot
            key = f"boot-{port}-{hashlib.sha256(identifier).hexdigest()}"
        self.address = directory / (key + ".json")
        self.lease = directory / (key + ".sqlite3")

    def _clear_address_if_idle(self):
        with closing(sqlite3.connect(self.lease, timeout=0)) as lease:
            try:
                lease.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as error:
                if (error.sqlite_errorcode & 255) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                    return False
                raise
            self.address.unlink(missing_ok=True)
            return True

    def request(self, command):
        try:
            port, token = json.loads(self.address.read_text(encoding="utf8"))
            if (
                type(port) is not int or not 1 <= port <= 65535
                or not isinstance(token, str) or not token.isascii()
                or not token.isprintable() or not token.strip()
            ):
                raise ValueError("Invalid local session address")
        except FileNotFoundError:
            return None
        except (ValueError, TypeError) as error:
            if self._clear_address_if_idle():
                return None
            raise ValueError(f"The running Alyp session on {self.serial} has an unreadable address.") from error
        conn = HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            conn.request("POST", "/" + command, headers={"Authorization": "Bearer " + token})
            response = conn.getresponse()
            if response.status not in (200, 409):
                raise HTTPException(f"Unexpected session response ({response.status})")
            data = response.read()
            if response.status == 409:
                raise ValueError(data.decode(errors="replace"))
            return data if command in ("frame", "preview") else json.loads(data)
        except (ConnectionError, TimeoutError, HTTPException, json.JSONDecodeError, UnicodeDecodeError) as error:
            if self._clear_address_if_idle():
                return None
            raise TimeoutError(
                f"The running Alyp session on {self.serial} did not respond."
            ) from error
        finally:
            conn.close()

    def serve(self, dispatch, *, aliases=(), boot=None):
        self.lease.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with ExitStack() as resources:
            routes = (self,) if boot is None else (self, boot)
            paths = {endpoint.lease for endpoint in (*routes, *aliases)}
            for path in sorted(paths):
                lease = resources.enter_context(
                    closing(sqlite3.connect(path, timeout=0, check_same_thread=False))
                )
                try:
                    lease.execute("BEGIN IMMEDIATE")
                except sqlite3.OperationalError as error:
                    if (error.sqlite_errorcode & 255) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                        raise ValueError("A session is already using this device") from error
                    raise
            server = resources.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), SessionHandler))
            token = secrets.token_urlsafe(32)
            server.authorization = "Bearer " + token
            server.dispatch = dispatch
            thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
            thread.start()
            resources.callback(thread.join)
            resources.callback(server.shutdown)
            address = json.dumps([server.server_port, token])
            for endpoint in routes:
                with output_file(endpoint.address) as temporary:
                    temporary.touch(mode=0o600)
                    temporary.write_text(address, encoding="utf8")
                resources.callback(endpoint.address.unlink, missing_ok=True)
            return resources.pop_all().close
