from dataclasses import asdict, replace

import tomli_w

from .files import output_file

STEPS = (
    ("left_top", "Top-left corner of the play area"),
    ("right_bottom", "Bottom-right corner of the play area"),
    ("move", "Movement joystick center"),
    ("attack", "Attack button center"),
    ("super", "Super button center"),
    ("gadget", "Gadget button center"),
    ("hypercharge", "Hypercharge button center"),
)


def calibrated(settings, points):
    if not isinstance(points, (list, tuple)) or len(points) != len(STEPS):
        raise ValueError("Mark all seven calibration points")
    for (_, label), point in zip(STEPS, points):
        if (
            not isinstance(point, (list, tuple)) or len(point) != 2
            or any(type(v) not in (int, float) or not 0 <= v <= 1 for v in point)
        ):
            raise ValueError(f"{label} must be inside the screenshot")
    (left, top), (right, bottom), *controls = points
    if right <= left or bottom <= top:
        raise ValueError("The two corners must enclose the play area")
    mapped = {}
    for (key, label), (x, y) in zip(STEPS[2:], controls):
        if not (left <= x <= right and top <= y <= bottom):
            raise ValueError(f"{label} must be inside the game area")
        mapped[key] = ((x - left) / (right - left), (y - top) / (bottom - top))
    return replace(settings, viewport=(left, top, right, bottom), controls=mapped)


def save(settings, path=None):
    data = asdict(settings)
    if settings.default_playstyle is None:
        del data["default_playstyle"], data["brawler_playstyles"]
    else:
        for row in data["queue"]:
            del row["style"]
    profile = tomli_w.dumps(data)
    if path is not None:
        with output_file(path) as temporary:
            temporary.write_bytes(profile.encode("utf8"))
    return profile
