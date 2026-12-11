import os
import re
import shutil
import socket
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from pathlib import Path


class Cancelled(Exception):
    pass


def _windows_pipe(stack):
    import _winapi
    from msvcrt import open_osfhandle

    read, write = _winapi.CreatePipe(None, 65536)
    try:
        reader = open_osfhandle(read, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        _winapi.CloseHandle(read)
        _winapi.CloseHandle(write)
        raise
    stack.callback(os.close, reader)
    try:
        writer = open_osfhandle(write, os.O_WRONLY | os.O_BINARY)
    except BaseException:
        _winapi.CloseHandle(write)
        raise
    return reader, stack.enter_context(os.fdopen(writer, "wb"))


@contextmanager
def _command_process(command):
    with ExitStack() as pipes:
        readers = ()
        if os.name == "nt":
            output, stdout = _windows_pipe(pipes)
            errors, stderr = _windows_pipe(pipes)
            readers = output, errors
        else:
            stdout = stderr = subprocess.PIPE
        with subprocess.Popen(
            command,
            stdout=stdout,
            stderr=stderr,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ) as process:
            if readers:
                stdout.close()
                stderr.close()
            yield process, readers


def _windows_output(process, readers, timeout, cancel):
    from _winapi import PeekNamedPipe
    from msvcrt import get_osfhandle

    output, errors = bytearray(), bytearray()
    streams = [
        (descriptor, get_osfhandle(descriptor), buffer)
        for descriptor, buffer in zip(readers, (output, errors))
    ]
    deadline = time.monotonic() + timeout
    delay = 0.001
    while True:
        if cancel and cancel():
            raise Cancelled()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(process.args, timeout)
        exited = process.poll() is not None
        read = False
        for descriptor, handle, buffer in streams:
            try:
                available, _ = PeekNamedPipe(handle, 0)
            except OSError as error:
                if error.winerror not in (109, 232, 233):
                    raise
                continue
            if available:
                data = os.read(descriptor, min(available, 65536))
                buffer.extend(data)
                read |= bool(data)
        if read:
            delay = 0.001
        elif exited:
            return bytes(output), bytes(errors)
        else:
            time.sleep(min(delay, remaining))
            delay = min(delay * 2, 0.01)


def _posix_output(process, timeout, cancel):
    deadline = time.monotonic() + timeout
    while True:
        if cancel and cancel():
            raise Cancelled()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired(process.args, timeout)
        try:
            return process.communicate(
                timeout=min(remaining, 0.1) if cancel else remaining
            )
        except subprocess.TimeoutExpired:
            if cancel is None:
                raise


def execute(command, timeout=10, cancel=None):
    if cancel and cancel():
        raise Cancelled()
    with _command_process(command) as (process, readers):
        try:
            if readers:
                result, error = _windows_output(process, readers, timeout, cancel)
            else:
                result, error = _posix_output(process, timeout, cancel)
            if cancel and cancel():
                raise Cancelled()
        except BaseException:
            if process.poll() is None:
                process.kill()
            raise
        if process.returncode:
            raise subprocess.CalledProcessError(
                process.returncode, command, result, error
            )
    return result


def transport_lost(error, serial):
    if not isinstance(error, subprocess.CalledProcessError):
        return False
    last_line = (error.stderr or b"").rstrip().rpartition(b"\n")[2].strip()
    message = last_line.removeprefix(b"adb: ").removeprefix(b"error: ")
    return message in (
        b"device offline",
        b"no devices/emulators found",
        f"device '{serial}' not found".encode(),
    )


def adb_path():
    filename = "adb.exe" if os.name == "nt" else "adb"
    override = os.getenv("ALYP_ADB")
    if override and Path(override).is_file():
        return override
    if getattr(sys, "frozen", False):
        bundled = Path(sys.executable).parent / "platform-tools" / filename
        if bundled.is_file():
            return str(bundled)
    for variable in ("ANDROID_SDK_ROOT", "ANDROID_HOME"):
        root = os.getenv(variable)
        if root:
            candidate = Path(root) / "platform-tools" / filename
            if candidate.is_file():
                return str(candidate)
    command = shutil.which("adb")
    if command:
        return command
    defaults = [
        Path.home() / "Android/Sdk",
        Path.home() / "Library/Android/sdk",
        Path(os.getenv("LOCALAPPDATA", Path.home())) / "Android/Sdk",
    ]
    options = [root / "platform-tools" / filename for root in defaults]
    if os.name == "nt":
        options.append(Path("C:/Android/Android/platform-tools/adb.exe"))
        if os.getenv("ProgramFiles"):
            options.append(Path(os.environ["ProgramFiles"]) / "BlueStacks_nxt/HD-Adb.exe")
    for option in options:
        if option.is_file():
            return str(option)
    if os.name == "nt" and getattr(sys, "frozen", False):
        raise ValueError("ADB is missing from this installation. Extract the entire Alyp ZIP and open Alyp.exe.")
    raise ValueError(
        "ADB was not found. Install Android platform-tools or set ALYP_ADB to the emulator's ADB executable."
    )


def device_states(cancel=None, *, executable=None, timeout=10):
    if cancel and cancel():
        raise Cancelled()
    result = execute(
        [executable or adb_path(), "devices"], timeout=timeout, cancel=cancel
    ).decode("utf8", errors="replace")
    states = {}
    for line in result.partition("List of devices attached")[2].splitlines():
        match = re.match(
            r"^\s*(\S+)\s+(device|offline|unauthorized|recovery|bootloader|sideload|rescue|host|connecting|authorizing|no permissions)(?:\s|$)",
            line,
        )
        if match:
            states[match[1]] = match[2]
    return states


def _bluestacks_ports():
    if os.name != "nt" or not os.getenv("ProgramData"):
        return ()
    config = Path(os.environ["ProgramData"]) / "BlueStacks_nxt/bluestacks.conf"
    try:
        settings = config.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError):
        return ()
    if not re.search(r'^bst\.enable_adb_access="1"\s*$', settings, re.M):
        return ()
    instances = {}
    for instance, status, value in re.findall(
        r'^bst\.instance\.([^.]+)\.(status\.)?adb_port="([0-9]{1,5})"\s*$',
        settings,
        re.M,
    ):
        port = int(value)
        if 1024 <= port <= 65535 and (status or instance not in instances):
            instances[instance] = port
    return tuple(dict.fromkeys(instances.values()))


def _local_listener(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.15):
            return True
    except OSError:
        return False


def _mumu_port_groups():
    if os.name != "nt" or not os.getenv("ProgramFiles"):
        return ((7555,),)
    from xml.etree import ElementTree

    instances = Path(os.environ["ProgramFiles"]) / "Netease/MuMuPlayer/vms"
    groups = []
    for path in instances.glob("*/*.nemu"):
        try:
            rules = ElementTree.parse(path).iterfind(".//{*}Forwarding")
            ports = [
                int(rule.get("hostport")) for rule in rules
                if rule.get("guestport") == "5555" and rule.get("proto") == "1"
                and rule.get("hostip", "") in ("", "127.0.0.1")
                and re.fullmatch(r"[0-9]{1,5}", rule.get("hostport", ""))
                and 0 < int(rule.get("hostport")) <= 65535
            ]
        except (OSError, ElementTree.ParseError):
            continue
        if ports:
            groups.append(tuple(ports))
    return tuple(groups) or ((7555,),)


def _boot_id(executable, serial, cancel):
    try:
        identifier = execute(
            [executable, "-s", serial, "exec-out", "cat", "/proc/sys/kernel/random/boot_id"],
            timeout=1, cancel=cancel,
        ).strip().lower()
    except (OSError, subprocess.SubprocessError):
        return None
    if re.fullmatch(rb"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", identifier):
        return identifier
    return None


def emulator_port(serial):
    emulator = re.fullmatch(r"emulator-([0-9]{1,5})", serial)
    if emulator:
        return int(emulator[1]) + 1
    loopback = re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})", serial, re.I)
    return int(loopback[1]) if loopback else None


def emulator_transports(port):
    return f"emulator-{port - 1}", f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"


def _boot_ids(executable, serials, cancel=None):
    if len(serials) == 1:
        serial = serials[0]
        return {serial: _boot_id(executable, serial, cancel)}
    with ThreadPoolExecutor(max_workers=min(4, len(serials))) as pool:
        checks = {serial: pool.submit(_boot_id, executable, serial, cancel) for serial in serials}
        return {serial: check.result() for serial, check in checks.items()}


def emulator_identity(serial, port):
    try:
        executable = adb_path()
        states = device_states(executable=executable, timeout=1)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None, ()
    if states.get(serial) != "device":
        return None, ()
    candidates = [name for name, state in states.items() if state == "device" and emulator_port(name) == port]
    boots = _boot_ids(executable, candidates)
    boot = boots[serial]
    if boot is None:
        return None, ()
    return boot, tuple(name for name, identity in boots.items() if identity == boot and name != serial)


def emulator_boot(serial):
    try:
        executable = adb_path()
    except (OSError, ValueError):
        return None
    return _boot_id(executable, serial, None)


def device_choices(states, preferred=None, *, executable=None, cancel=None):
    ports = {}
    for serial, state in states.items():
        if state != "device":
            continue
        if (port := emulator_port(serial)) is not None:
            ports.setdefault(port, []).append(serial)

    groups = []
    if len(ports) > 1:
        for aliases in _mumu_port_groups():
            members = [serial for port in aliases for serial in ports.pop(port, ())]
            if len(members) > 1:
                groups.append(members)
    groups.extend(serials for serials in ports.values() if len(serials) > 1)
    if not groups:
        return states

    identifiers = _boot_ids(executable or adb_path(), [serial for serials in groups for serial in serials], cancel)
    hidden = set()
    for serials in groups:
        boots = {}
        for serial in serials:
            if (identifier := identifiers[serial]) is not None:
                boots.setdefault(identifier, []).append(serial)
        for aliases in boots.values():
            keep = preferred if preferred in aliases else next(
                (serial for serial in aliases if serial.startswith("emulator-")), aliases[0]
            )
            hidden.update(serial for serial in aliases if serial != keep)
    return {serial: state for serial, state in states.items() if serial not in hidden} if hidden else states


def discover_devices(remembered=None, *, settle=True):
    executable = adb_path()
    states = device_states(executable=executable)
    listeners = {}

    def listening(port):
        if port not in listeners:
            listeners[port] = _local_listener(port)
        return listeners[port]

    def listed(port):
        return {
            states[serial] for serial in emulator_transports(port)
            if serial in states and states[serial] != "offline"
        }

    configured_ports = _bluestacks_ports()
    if not configured_ports and (remembered or "").lower() not in ("127.0.0.1:5555", "localhost:5555"):
        configured_ports = (5555,)
    ports = [
        port
        for port in configured_ports
        if not listed(port) and listening(port)
    ]
    mumu_groups = _mumu_port_groups()
    preferred_port = emulator_port(remembered or "")
    for group in mumu_groups:
        if any(listed(port) for port in group):
            continue
        ordered = (preferred_port, *group) if preferred_port in group else group
        for port in dict.fromkeys(ordered):
            if port in ports or listening(port):
                if port not in ports:
                    ports.append(port)
                break
    for attempt in range(4 if settle else 0):
        waiting = (
            any(not listed(port) for port in ports)
            or (not states and attempt < 2)
            or ("device" not in states.values() and "offline" in states.values())
        )
        if not waiting:
            break
        time.sleep(0.25)
        states = device_states(executable=executable)
    missing = [
        port for port in ports if not listed(port)
        and not any(port in group and any(listed(alias) for alias in group) for group in mumu_groups)
    ]

    def connect_port(port):
        try:
            execute([executable, "connect", f"127.0.0.1:{port}"], timeout=2)
        except subprocess.SubprocessError:
            return False
        return True

    if len(missing) > 1:
        with ThreadPoolExecutor(max_workers=min(4, len(missing))) as pool:
            requests_completed = sum(pool.map(connect_port, missing)) > 0
    else:
        requests_completed = bool(missing) and connect_port(missing[0])
    if requests_completed:
        states = device_states(executable=executable)
    if settle and missing and any(not listed(port) for port in missing):
        time.sleep(0.25)
        states = device_states(executable=executable)
    if (
        isinstance(remembered, str) and network_address(remembered)
        and states.get(remembered) in (None, "offline")
        and remembered not in {f"127.0.0.1:{port}" for port in ports}
        and (settle or preferred_port is None or remembered.startswith("[") or listening(preferred_port))
        and remembered not in {
            f"{host}:{port}"
            for port in configured_ports if (visible := listed(port)) and "device" not in visible
            for host in ("127.0.0.1", "localhost")
        }
    ):
        try:
            execute([executable, "connect", remembered], timeout=2)
        except subprocess.SubprocessError:
            pass
        else:
            states = device_states(executable=executable)
    return device_choices(states, remembered, executable=executable)


def devices(cancel=None, *, include_aliases=False):
    states = device_states(cancel)
    if not include_aliases:
        states = device_choices(states, cancel=cancel)
    return [serial for serial, state in states.items() if state == "device"]


def network_address(address):
    match = re.fullmatch(
        r"(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9a-fA-F:]+\]):([0-9]{1,5})", address
    )
    return bool(match and 1 <= int(match[1]) <= 65535)


def connect_with_states(address, cancel=None):
    if not network_address(address):
        raise ValueError("Enter an ADB address as host:port")
    if cancel and cancel():
        raise Cancelled()
    executable = adb_path()
    output = execute(
        [executable, "connect", address], timeout=15, cancel=cancel
    ).decode("utf8", errors="replace").strip()
    states = device_states(cancel, executable=executable)
    state = states.get(address)
    acknowledged = output in (f"connected to {address}", f"already connected to {address}")
    for _ in range(4):
        if not acknowledged or state not in (None, "offline", "connecting", "authorizing"):
            break
        if cancel and cancel():
            raise Cancelled()
        time.sleep(0.25)
        states = device_states(cancel, executable=executable, timeout=2)
        state = states.get(address)
    if state == "unauthorized":
        raise ValueError(f"Approve USB debugging on {address}, then reconnect.")
    if state != "device":
        if state:
            raise ValueError(f"ADB reports {address} as {state}.")
        if not output or acknowledged:
            raise ValueError(f"{address} is missing from the ADB device list.")
        raise ValueError(output)
    return output, states


def connect(address, cancel=None):
    reply, _ = connect_with_states(address, cancel)
    return reply
