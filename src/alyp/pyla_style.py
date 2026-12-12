import ast
import json
import math
import sys
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from weakref import finalize

from .settings import brawler_key, catalog_by_key

MAX_BYTES = 64 * 1024
LIMITS = {
    "max_feed_duration_secs": 0.05,
    "max_memory": 4 * 1024**2,
    "max_recursion_depth": 64,
    "max_suspensions": 128,
    "max_total_sleep_secs": 0,
}


def read_style(path):
    if path.suffix.lower() != ".pyla":
        raise ValueError("Choose a .pyla playstyle")
    with path.open("rb") as stream:
        raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("Playstyles must be under 64 KiB")
    header, _, code = raw.decode("utf-8-sig").partition("\n")
    try:
        meta = json.loads(header)
        name = meta["name"].strip()
        if (
            not name
            or not name.isprintable()
            or name in ("__proto__", "prototype", "constructor")
            or len(name) > 80
            or not code.strip()
        ):
            raise ValueError
        ast.parse(code)
    except SyntaxError as exc:
        raise ValueError(
            f"Invalid playstyle at line {exc.lineno + 1}: {exc.msg}"
        ) from exc
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise ValueError(
            "Expected a Pyla JSON header with a name, followed by a script"
        ) from exc
    return {"name": name, "code": code}


HELPERS = """
import math, random, time

JOYSTICK_RADIUS = 100
height = 1080
TILE_SIZE = 54
PI = math.pi
debug = False
current_brawler = brawler
height_ratio = 1
width_ratio = width / 1920
seconds_to_hold_attack_after_reaching_max = 0
movement = (0, 0)
actions = []
enemy_data = enemy_brawler_data + enemy_spawnable_data


def attack(touch_up=True, touch_down=True):
    if touch_down or touch_up:
        actions.append(
            "attack" if touch_down and touch_up else "hold" if touch_down else "release"
        )


def use_super():
    actions.append("super")


def use_gadget():
    actions.append("gadget")


def use_hypercharge():
    actions.append("hypercharge")


def normalize_move(x, y, radius=JOYSTICK_RADIUS):
    length = math.hypot(x, y)
    return (x * radius / length, y * radius / length) if length else (0, 0)


def get_entity_pos(box):
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)


def get_actual_player_box(box):
    x = (box[0] + box[2]) / 2
    return [x - 53, box[3] - 106, x + 53, box[3]]


def get_distance(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def get_brawler_range(name):
    info = brawlers_info[name]
    return info["safe_range"], info["attack_range"], info["super_range"]


def must_brawler_hold_attack(name, infos=None):
    return brawlers_info[name]["hold_attack"] > 0


def is_there_enemy(enemies):
    return bool(enemies)


is_there_enemy_spawnable = is_there_enemy


def is_enemy_spawnable(box):
    return box in enemy_spawnable_data


def intersects(a, b, boxes, margin):
    dx, dy = b[0] - a[0], b[1] - a[1]
    for x1, y1, x2, y2 in boxes:
        lo, hi = 0, 1
        for start, delta, low, high in (
            (a[0], dx, x1 - margin, x2 + margin),
            (a[1], dy, y1 - margin, y2 + margin),
        ):
            if delta == 0:
                if not low <= start <= high:
                    lo = 2
                    break
            else:
                u, v = (low - start) / delta, (high - start) / delta
                lo, hi = max(lo, min(u, v)), min(hi, max(u, v))
        if lo <= hi:
            return True
    return False


def is_enemy_hittable(player_pos, enemy_pos, walls_list, skill_type):
    ignores = brawlers_info[brawler][
        "ignore_walls_for_supers"
        if skill_type == "super"
        else "ignore_walls_for_attacks"
    ]
    return ignores or not intersects(player_pos, enemy_pos, walls_list, 0)


def is_path_blocked(player_box, move_direction, walls_list, distance=None):
    if distance is None:
        distance = TILE_SIZE
    x, y = get_entity_pos(get_actual_player_box(player_box))
    dx, dy = move_direction
    length = math.hypot(dx, dy)
    return bool(
        length >= 1
        and intersects(
            (x, y),
            (x + dx * distance / length, y + dy * distance / length),
            walls_list,
            53,
        )
    )


def find_closest_enemy(enemies, player_coords, walls_list, skill_type="attack"):
    best = None
    for box in enemies:
        pos = get_entity_pos(box)
        candidate = (
            not is_enemy_hittable(player_coords, pos, walls_list, skill_type),
            get_distance(player_coords, pos),
            pos,
        )
        if best is None or candidate < best:
            best = candidate
    return (best[2], best[1]) if best else (None, None)


def find_closest_teammate(teammates, player_coords, walls_list):
    if not teammates:
        return None, float("inf")
    distance, pos = min(
        (get_distance(player_coords, get_entity_pos(box)), get_entity_pos(box))
        for box in teammates
    )
    return pos, distance


find_closest_enemy_spawnable = find_closest_enemy


def get_random_movement():
    return random.randint(-75, 75), random.randint(-75, 75)


def is_there_poison_gas(player_data, threshold=7000, area_from_player_checked=1.5):
    return gas_counts(threshold, area_from_player_checked)


def rotate_movement(move_str, angle_radian):
    x, y = move_str
    return x * math.cos(angle_radian) - y * math.sin(angle_radian), x * math.sin(
        angle_radian
    ) + y * math.cos(angle_radian)


time_now = time.time
random_int = random.randint
"""


def rectangles(mask, width):
    boxes = []
    active = {}
    height, columns = mask.shape
    for y, row in enumerate(mask):
        runs = {}
        x = 0
        while x < columns:
            if not row[x]:
                x += 1
                continue
            start = x
            while x < columns and row[x]:
                x += 1
            key = start, x
            box = active.get(key)
            if box is None:
                box = [
                    start * width / columns,
                    y * 1080 / height,
                    x * width / columns,
                    0,
                ]
                boxes.append(box)
            box[3] = (y + 1) * 1080 / height
            runs[key] = box
        active = runs
    return boxes


class PylaStyle:
    def __init__(self, source):
        from pydantic_monty import Monty

        binary = None
        if getattr(sys, "frozen", False):
            binary = str(
                Path(sys._MEIPASS)
                / ("monty.exe" if sys.platform == "win32" else "monty")
            )
        manager = Monty(binary_path=binary, max_processes=1, request_timeout=2)
        self.pool = manager.__enter__()
        self.close = finalize(self, manager.__exit__, None, None, None)
        self.source = HELPERS + "\n" + source + "\n(movement, actions, persistent_data)"
        self.state = {"time_since_holding_attack": None}
        self.geometry = None
        self.last_movement = (0, 0)
        self.changed = 0

    def run(
        self, objects, player, terrain, ratio, entry, frame, controls, showdown, now
    ):
        import cv2
        import numpy as np

        from ._vision_native import charged

        width = 1080 * ratio

        def box(obj):
            x1, y1, x2, y2 = obj.box
            return [x1 * width, y1 * 1080, x2 * width, y2 * 1080]

        if self.geometry is not terrain:
            tiles = cv2.resize(
                terrain,
                (max(12, round(40 * ratio)), 40),
                interpolation=cv2.INTER_NEAREST,
            )
            self.walls = rectangles(np.isin(tiles, [1, 3, 4, 5, 6, 13]), width)
            self.bushes = rectangles(tiles == 2, width)
            self.geometry = terrain
        name = entry.brawler.lower() or "player"
        info = {
            "safe_range": (entry.retreat_range or entry.reach * 0.45) * 1080,
            "attack_range": entry.reach * 1080,
            "super_range": entry.super_reach * 1080,
            "hold_attack": entry.hold_seconds,
            "ignore_walls_for_attacks": entry.lob,
            "ignore_walls_for_supers": entry.super_lob,
            "super_type": catalog_by_key()
            .get(brawler_key(name), {})
            .get("super_type", "damage"),
        }

        @lru_cache(maxsize=4)
        def gas_counts(threshold, radius):
            counts = dict.fromkeys(("up", "down", "left", "right"), 0)
            if showdown is None:
                return counts
            if not all(
                type(v) in (float, int) and math.isfinite(v)
                for v in (radius, threshold)
            ):
                raise ValueError("Invalid gas detection range")
            h, w = showdown.shape[:2]
            scale = h / 1080
            x = round((player.box[0] + player.box[2]) * w / 2)
            y = round(player.box[3] * h - 53 * scale)
            extent = (0.5 + min(10, max(0, radius))) * 106 * scale
            left, top = max(0, int(x - extent)), max(0, int(y - extent))
            region = showdown[
                top : max(0, int(y + extent)), left : max(0, int(x + extent))
            ]
            if not region.size:
                return counts
            mask = cv2.inRange(
                cv2.cvtColor(region, cv2.COLOR_BGR2HSV), (30, 90, 221), (57, 114, 235)
            )
            cx, cy = max(0, x - left), max(0, y - top)
            for direction, part in zip(
                counts, (mask[:cy], mask[cy:], mask[:, :cx], mask[:, cx:])
            ):
                count = cv2.countNonZero(part) if part.size else 0
                equivalent = round(count / scale**2)
                if equivalent > threshold:
                    counts[direction] = equivalent
            return counts

        inputs = dict(
            width=width,
            brawler=name,
            brawlers_info={name: info},
            player_data=box(player),
            walls=self.walls,
            bushes=self.bushes,
            persistent_data=self.state,
            last_movement=self.last_movement,
            last_movement_change_time=self.changed,
        )
        for key, label in (
            ("enemy_brawler", "enemy"),
            ("teammate", "teammate"),
            ("enemy_spawnable", "enemy_spawnable"),
            ("teammate_spawnable", "teammate_spawnable"),
            ("ignored_spawnable", "ignored_spawnable"),
        ):
            inputs[key + "_data"] = [box(o) for o in objects if o.label == label]
        for key, hues in (
            ("super", (17, 35)),
            ("hypercharge", (130, 168)),
            ("gadget", (39, 90)),
        ):
            inputs["is_" + key + "_ready"] = bool(
                key in entry.abilities and charged(frame, controls[key], hues)
            )
        try:
            with self.pool.checkout(
                limits=LIMITS,
                os_policy={
                    "sleep": "zero",
                    "datetime": datetime.fromtimestamp(now, timezone.utc),
                },
            ) as tick:
                move, actions, state = tick.feed_run(
                    self.source,
                    inputs=inputs,
                    external_lookup={"gas_counts": gas_counts},
                    print_callback=lambda *_: None,
                )
            x, y = move
            if (
                not all(type(v) in (float, int) and math.isfinite(v) for v in (x, y))
                or not isinstance(actions, list)
                or len(actions) > 128
                or not isinstance(state, dict)
                or len(json.dumps(state, allow_nan=False)) > MAX_BYTES
            ):
                raise ValueError("Invalid movement, actions or persistent data")
            if any(
                action
                not in ("attack", "hold", "release", "super", "gadget", "hypercharge")
                for action in actions
            ):
                raise ValueError("Unknown combat action")
            if (x, y) != self.last_movement:
                self.changed = now
                self.last_movement = x, y
            self.state = state
            return (x, y), tuple(actions)
        except Exception as exc:
            raise ValueError(f"Playstyle {entry.style[5:]}: {str(exc)[:400]}") from exc
