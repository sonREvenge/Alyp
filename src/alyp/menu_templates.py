import json
from typing import NamedTuple

import cv2

from .images import pixel_digest, read_image
from .resources import asset_folder


class MenuMatch(NamedTuple):
    group: str
    label: str
    point: tuple[float, float] | None


class MenuTemplates:
    def __init__(self):
        self.folder = asset_folder() / "menus"
        self.rules = json.loads((self.folder / "rules.json").read_text())
        self.shape = None
        self.scaled = {}
        self.scores = {}
        self.popup = None

    @staticmethod
    def scale(image, w, h):
        height, width = image.shape[:2]
        size = int(width * (w / 1920)), int(height * (h / 1080))
        return cv2.resize(image, size) if min(size) > 0 else None

    @staticmethod
    def best_match(region, template):
        height, width = template.shape[:2]
        if region.shape[0] < height or region.shape[1] < width:
            return 0, (0, 0)
        _, score, _, point = cv2.minMaxLoc(cv2.matchTemplate(region, template, cv2.TM_CCOEFF_NORMED))
        return score, point

    def popup_center(self, frame, file, region, left, top):
        h, w = frame.shape[:2]
        if self.popup is None:
            image = read_image(self.folder / file)
            ratio = min(w / 1920, h / 1080)
            scaled = self.scale(image, 1920 * ratio, 1080 * ratio) if image is not None else None
            if scaled is None:
                return None
            self.popup = cv2.cvtColor(scaled, cv2.COLOR_BGR2GRAY)
        score, (x, y) = self.best_match(cv2.cvtColor(region, cv2.COLOR_BGR2GRAY), self.popup)
        if score >= 0.8:
            x += left
            y += top
        else:
            score, (x, y) = self.best_match(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), self.popup)
        if score >= 0.8:
            height, width = self.popup.shape
            return (x + width // 2) / w, (y + height // 2) / h
        return None

    def find(self, frame, groups=None):
        h, w = frame.shape[:2]
        if self.shape != (h, w):
            self.scaled.clear()
            self.scores.clear()
            self.popup = None
            self.shape = h, w
        sx, sy = w / 1920, h / 1080
        regions = {}
        for file, group, (x, y, width, height), label, tap in self.rules:
            if groups is not None and group not in groups:
                continue
            if file not in self.scaled:
                image = read_image(self.folder / file)
                self.scaled[file] = self.scale(image, w, h) if image is not None else None
            template = self.scaled[file]
            if template is None:
                continue
            left, top = int(x * sx), int(y * sy)
            region = frame[top : top + int(height * sy), left : left + int(width * sx)]
            bounds = x, y, width, height
            if bounds not in regions:
                regions[bounds] = pixel_digest(region)
            digest = regions[bounds]
            cached = self.scores.get(file)
            if cached is None or cached[0] != digest:
                score, _ = self.best_match(region, template)
                self.scores[file] = digest, score
            else:
                score = cached[1]
            if score <= (0.90 if group == "result" and label.startswith("rank-") else 0.75):
                continue
            point = (tap[0] / 1920, tap[1] / 1080) if tap else None
            if group == "overlay":
                point = self.popup_center(frame, file, region, left, top)
            return MenuMatch(group, label, point)
        return None
