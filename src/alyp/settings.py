import json
import math
import re
import tomllib
import unicodedata
from dataclasses import dataclass, field, replace
from functools import cache
from pathlib import Path

from .resources import asset_folder

DEFAULT_CONTROLS = {
    "move": (0.094, 0.833),
    "attack": (0.897, 0.734),
    "super": (0.788, 0.816),
    "gadget": (0.857, 0.916),
    "hypercharge": (0.729, 0.916),
}
DEFAULT_TROPHY_REGION = (0.36, 0.10, 0.64, 0.33)
MENU_FRAME_MAX_AGE = 2.5
DEFAULT_ABILITIES = ("super", "gadget", "hypercharge")
BRAWL_BALL = "brawl_ball"
SOLO_SHOWDOWN = "solo_showdown"
DUO_SHOWDOWN = "duo_showdown"
TRIO_SHOWDOWN = "trio_showdown"
SHOWDOWN_MODES = (SOLO_SHOWDOWN, DUO_SHOWDOWN, TRIO_SHOWDOWN)
GAME_MODES = ("auto", BRAWL_BALL, *SHOWDOWN_MODES)
CUSTOM_PRIORITIES = ("objectives", "opponents", "allies", "explore", "hold")


@cache
def brawler_catalog():
    return json.loads((asset_folder() / "brawlers.json").read_text(encoding="utf8"))


def brawler_key(name):
    return "".join(c for c in unicodedata.normalize("NFKD", name.casefold()) if c.isalnum())


@cache
def catalog_by_key():
    return {brawler_key(row["name"]): row for row in brawler_catalog()}


def combat_defaults(name):
    if not name or not isinstance(name, str):
        return {}
    row = catalog_by_key().get(brawler_key(name))
    return row["combat"].copy() if row else {}


@dataclass(frozen=True)
class Entry:
    brawler: str = ""
    matches: int = 0
    style: str = "balanced"
    reach: float = 0.43
    wins: int = 0
    trophies: int = 0
    abilities: tuple = DEFAULT_ABILITIES
    projectile_speed: float = 0
    lob: bool = False
    super_reach: float = 0.43
    super_lob: bool = False
    hold_seconds: float = 0
    retreat_range: float = 0
    manual_selection: bool = False

    def __post_init__(self):
        if type(self.lob) is not bool or type(self.super_lob) is not bool:
            raise ValueError("Wall behavior must be a boolean")
        for value in (
            self.reach,
            self.super_reach,
            self.projectile_speed,
            self.hold_seconds,
            self.retreat_range,
        ):
            if type(value) not in (int, float) or not math.isfinite(value):
                raise ValueError("Combat settings must be finite numbers")
        if self.projectile_speed < 0:
            raise ValueError("Invalid projectile speed")
        if not 0.05 <= self.reach <= 2 or not 0.05 <= self.super_reach <= 2:
            raise ValueError("Attack and Super range must be between 0.05 and 2")
        if not 0 <= self.hold_seconds <= 8:
            raise ValueError("Attack hold time must be between 0 and 8 seconds")
        if not 0 <= self.retreat_range <= 2:
            raise ValueError("Retreat range must be between 0 and 2")
        if not isinstance(self.abilities, (tuple, list)) or any(
            a not in DEFAULT_ABILITIES for a in self.abilities
        ):
            raise ValueError("Unknown ability")
        object.__setattr__(self, "abilities", tuple(self.abilities))
        if (
            not isinstance(self.brawler, str)
            or self.brawler
            and (
                not re.fullmatch(r"[\w &'\u2019.\-]{1,40}", self.brawler)
                or not any(c.isalnum() for c in self.brawler)
            )
        ):
            raise ValueError("Invalid brawler name")
        if any(
            type(v) is not int or v < 0
            for v in (self.matches, self.wins, self.trophies)
        ):
            raise ValueError("Targets must be nonnegative integers")
        if not isinstance(self.style, str) or (self.style not in ("balanced", "support", "survive", "custom") and not self.style.startswith("pyla:")):
            raise ValueError(f"Unknown playstyle {self.style}")
        if (
            type(self.manual_selection) is not bool
            or self.manual_selection
            and not self.brawler
        ):
            raise ValueError("Manual selection requires a named brawler")


@dataclass
class Settings:
    provider: str = "auto"
    threads: int = 4
    ocr_threads: int = 2
    combat_fps: int = 20
    menu_fps: int = 4
    minutes: float = 0
    confidence: float = 0.7
    max_frame_age: float = 0.7
    controls: dict = field(default_factory=lambda: DEFAULT_CONTROLS.copy())
    queue: tuple = (Entry(),)
    trophy_region: tuple = DEFAULT_TROPHY_REGION
    viewport: tuple = (0, 0, 1, 1)
    capture: str = "auto"
    capture_max_dimension: int = 0
    capture_bitrate: int = 6000000
    input: str = "auto"
    package: str = "com.supercell.brawlstars"
    record_trace: bool = False
    record_fps: int = 2
    record_limit_mb: int = 128
    recover_game: bool = False
    notify_goals: bool = False
    reconnect_seconds: int = 30
    play_again_on_win: bool = False
    low_memory_cpu: bool = False
    gpu_fp16: bool = False
    resume_queue: bool = False
    player_tag: str = ""
    game_mode: str = "auto"
    pyla_styles: dict = field(default_factory=dict)
    custom_priorities: tuple = CUSTOM_PRIORITIES
    default_playstyle: str | None = None
    brawler_playstyles: dict = field(default_factory=dict)

    def __post_init__(self):
        if (
            not isinstance(self.custom_priorities, (list, tuple))
            or len(self.custom_priorities) != len(CUSTOM_PRIORITIES)
            or any(self.custom_priorities.count(choice) != 1 for choice in CUSTOM_PRIORITIES)
        ):
            raise ValueError("Custom playstyle priorities must contain each action once")
        self.custom_priorities = tuple(self.custom_priorities)
        if (not isinstance(self.pyla_styles, dict) or len(self.pyla_styles) > 32
            or any(not isinstance(name, str) or not name.strip() or not name.isprintable()
                   or name in ("__proto__", "prototype", "constructor") or len(name) > 80 or not isinstance(code, str)
                   or not code.strip() or len(code.encode("utf8")) > 65536 for name, code in self.pyla_styles.items())):
            raise ValueError("Invalid Pyla playstyle library")
        if self.game_mode not in GAME_MODES:
            raise ValueError("Unknown game mode")
        if not isinstance(self.player_tag, str):
            raise ValueError("Invalid player tag")
        self.player_tag = self.player_tag.strip().removeprefix("#").upper()
        if self.player_tag and not re.fullmatch(r"[0289PYLQGRJCUV]{3,20}", self.player_tag):
            raise ValueError("Invalid player tag")
        if type(self.resume_queue) is not bool:
            raise ValueError("Resume queue must be a boolean")
        if type(self.low_memory_cpu) is not bool:
            raise ValueError("Low-memory CPU inference requires a boolean value")
        if type(self.gpu_fp16) is not bool:
            raise ValueError("GPU half precision requires a boolean value")
        if (
            type(self.reconnect_seconds) is not int
            or not 0 <= self.reconnect_seconds <= 120
        ):
            raise ValueError("ADB reconnect timeout must be between 0 and 120 seconds")
        if type(self.recover_game) is not bool or type(self.notify_goals) is not bool:
            raise ValueError("Recovery and goal notifications require boolean values")
        if type(self.play_again_on_win) is not bool:
            raise ValueError("Play again on win requires a boolean value")
        if type(self.ocr_threads) is not int or not 1 <= self.ocr_threads <= 3:
            raise ValueError("Menu OCR threads must be between 1 and 3")
        if (
            type(self.record_trace) is not bool
            or type(self.record_fps) is not int
            or not 1 <= self.record_fps <= 10
        ):
            raise ValueError(
                "Diagnostic recording requires a boolean flag and 1-10 sampled FPS"
            )
        if (
            type(self.record_limit_mb) is not int
            or not 16 <= self.record_limit_mb <= 1024
        ):
            raise ValueError("Recording limit must be between 16 and 1024 MB")
        if (
            any(
                type(v) is not int
                for v in (self.threads, self.combat_fps, self.menu_fps)
            )
            or not 1 <= self.threads <= 32
            or not 1 <= self.combat_fps <= 60
            or not 1 <= self.menu_fps <= 10
        ):
            raise ValueError("Threads must be 1-32, combat FPS 1-60 and menu FPS 1-10")
        if self.provider not in (
            "auto",
            "cpu",
            "cuda",
            "dml",
            "coreml",
            "rocm",
            "migraphx",
        ):
            raise ValueError("Unknown ONNX provider")
        if type(self.capture_max_dimension) is not int or (
            self.capture_max_dimension and not 320 <= self.capture_max_dimension <= 8192
        ):
            raise ValueError("Invalid capture size")
        if (
            type(self.capture_bitrate) is not int
            or not 250000 <= self.capture_bitrate <= 64000000
        ):
            raise ValueError("Invalid capture bitrate")
        if self.capture not in ("auto", "video", "snapshot") or self.input not in (
            "auto",
            "bridge",
            "shell",
        ):
            raise ValueError("Unknown capture or input mode")
        if not isinstance(self.package, str) or not re.fullmatch(
            r"[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+", self.package
        ):
            raise ValueError("Invalid Android package name")
        if any(
            type(v) not in (int, float) or not math.isfinite(v)
            for v in (self.minutes, self.confidence, self.max_frame_age)
        ):
            raise ValueError("Session settings must be finite numbers")
        if self.minutes < 0 or not 0 < self.confidence < 1:
            raise ValueError("Invalid duration or confidence threshold")
        if not 0.05 <= self.max_frame_age <= 5:
            raise ValueError("Maximum frame age must be between 0.05 and 5 seconds")
        if not self.queue or any(not isinstance(e, Entry) for e in self.queue):
            raise ValueError("The queue must contain at least one brawler")
        allowed_styles = {"balanced", "survive", "support", "custom", *("pyla:" + name for name in self.pyla_styles)}
        if not isinstance(self.brawler_playstyles, dict) or any(
            not isinstance(key, str) or not key or key != brawler_key(key)
            or not isinstance(style, str) or style not in allowed_styles
            for key, style in self.brawler_playstyles.items()
        ):
            raise ValueError("Invalid brawler playstyle")
        if self.default_playstyle is not None or self.brawler_playstyles:
            if self.default_playstyle is None:
                self.default_playstyle = "balanced"
            if not isinstance(self.default_playstyle, str) or self.default_playstyle not in allowed_styles:
                raise ValueError("Invalid default playstyle")
            self.queue = tuple(
                replace(entry, style=self.brawler_playstyles.get(brawler_key(entry.brawler), self.default_playstyle))
                for entry in self.queue
            )
        for entry in self.queue:
            if entry.style.startswith("pyla:") and entry.style[5:] not in self.pyla_styles:
                raise ValueError(f"Missing imported playstyle: {entry.style[5:]}")
        if self.combat_fps < 2 and any(e.hold_seconds for e in self.queue):
            raise ValueError("Charged attacks require at least 2 combat FPS")
        if any(not (e.matches or e.wins or e.trophies) for e in self.queue[:-1]):
            raise ValueError("Only the last queue entry can run indefinitely")
        for bounds in (self.trophy_region, self.viewport):
            if (
                not isinstance(bounds, (tuple, list))
                or len(bounds) != 4
                or any(type(v) not in (int, float) for v in bounds)
            ):
                raise ValueError("Invalid image region")
            left, top, right, bottom = bounds
            if not (0 <= left < right <= 1 and 0 <= top < bottom <= 1):
                raise ValueError("Invalid image region")
        self.trophy_region = tuple(self.trophy_region)
        if not isinstance(self.controls, dict) or set(self.controls) != set(
            DEFAULT_CONTROLS
        ):
            raise ValueError("Invalid control names")
        if any(
            not isinstance(p, (tuple, list))
            or len(p) != 2
            or any(type(v) not in (int, float) or not 0 <= v <= 1 for v in p)
            for p in self.controls.values()
        ):
            raise ValueError("Invalid control coordinates")


    def playstyle_context(self, entry, frame):
        if entry.style.startswith("pyla:"):
            return self.pyla_styles[entry.style[5:]], entry, frame, self.controls
        return None


def load(path=None):
    if not path:
        return Settings()
    with Path(path).open("rb") as stream:
        return parse(tomllib.load(stream))


def pyla_count(value):
    if isinstance(value, str):
        return int(value.strip() or "0", 10)
    return value


def import_pyla_queue(source):
    with source.open("rb") as stream:
        data = stream.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError("Choose a Pyla queue under 1 MB.")
    try:
        rows = json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise ValueError("This file is not a valid Pyla JSON queue.") from exc
    if isinstance(rows, dict):
        rows = rows.get("items")
    if not isinstance(rows, list) or len(rows) > 500:
        raise ValueError("A Pyla queue must be a list of up to 500 entries.")
    entries = []
    for number, row in enumerate(rows, 1):
        try:
            name = row["brawler"].strip()
            kind = row.get("type", "trophies").strip().lower()
            goal = pyla_count(row["push_until"])
            if (
                not name
                or kind not in ("trophies", "wins")
                or type(goal) is not int
                or goal <= 0
            ):
                raise ValueError()
            target = goal
            if kind == "wins":
                current_wins = pyla_count(row.get("wins") or 0)
                if type(current_wins) is not int or current_wins < 0:
                    raise ValueError()
                target -= current_wins
            if target > 0:
                values = {"brawler": name, kind: target}
                auto_pick = row.get("automatically_pick", True)
                if str(auto_pick).strip().lower() not in ("1", "true", "yes", "on"):
                    values["manual_selection"] = True
                Entry(**values)
                entries.append(values)
        except (AttributeError, KeyError, TypeError, ValueError):
            raise ValueError(
                f"Pyla queue entry {number} needs a brawler and a positive target."
            ) from None
    return entries


def parse(data):
    if not isinstance(data, dict):
        raise ValueError("The profile must contain TOML tables")
    data = dict(data)
    if "queue" in data:
        rows = data["queue"]
        if not isinstance(rows, (list, tuple)) or any(
            not isinstance(row, dict) for row in rows
        ):
            raise ValueError("Each brawler needs its own [[queue]] table")
        rows = [row.copy() for row in rows]
        trio_flags = [row.pop(TRIO_SHOWDOWN, False) for row in rows]
        if any(type(flag) is not bool for flag in trio_flags):
            raise ValueError("Trio Showdown scoring must be a boolean")
        if trio_flags and all(trio_flags):
            data.setdefault("game_mode", TRIO_SHOWDOWN)
        try:
            data["queue"] = tuple(
                Entry(**(combat_defaults(row.get("brawler", "")) | row)) for row in rows
            )
        except TypeError as error:
            raise ValueError(f"Invalid brawler settings: {error}") from error
    controls = data.get("controls", {})
    if not isinstance(controls, dict):
        raise ValueError("Controls must be a TOML table")
    data["controls"] = DEFAULT_CONTROLS | controls
    try:
        return Settings(**data)
    except TypeError as error:
        raise ValueError(f"Invalid profile settings: {error}") from error
