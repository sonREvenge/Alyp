import json
from math import sqrt
from typing import NamedTuple

import cv2
import numpy as np

from ._vision_native import block_sums
from .images import pixel_digest, read_image
from .resources import asset_folder


class MenuMatch(NamedTuple):
    group: str
    label: str
    point: tuple[float, float] | None


class CorrelationBound(NamedTuple):
    step: int
    pattern: np.ndarray
    minimum: float

    @classmethod
    def build(cls, template, threshold):
        height, width = template.shape[:2]
        if min(height, width) < 16:
            return None
        energy = float(np.sum(cv2.meanStdDev(template)[1] ** 2)) * height * width
        if not energy:
            return None
        tolerance = sqrt(energy * (1 - (threshold - 0.01) ** 2))
        step = min(12, max(2, round(min(height, width) / (18 if threshold >= 0.9 else 28))))
        while step >= 2:
            bound = cls.for_step(template, step, tolerance)
            if bound and bound.minimum >= (0.26 if step == 2 else 0.36):
                return bound
            step -= max(1, step // 3)
        return None

    @classmethod
    def for_step(cls, template, step, tolerance):
        height, width = template.shape[:2]
        rows, cols = (height + 1) // step - 1, (width + 1) // step - 1
        sums = cv2.boxFilter(template, cv2.CV_32F, (step, step), anchor=(0, 0), normalize=False)
        grid = sums[:rows * step, :cols * step].reshape(rows, step, cols, step, 3)
        shifts = grid.transpose(1, 3, 0, 2, 4).astype(np.float64)
        shifts -= shifts.mean(axis=(2, 3), keepdims=True)
        lengths = np.sqrt(np.einsum("...yxc,...yxc->...", shifts, shifts))
        if lengths.min() <= step * tolerance:
            return None
        pattern = shifts.mean(axis=(0, 1))
        norm = sqrt(float(np.sum(pattern**2)))
        if not norm:
            return None
        pattern /= norm
        alignment = np.einsum("...yxc,yxc->...", shifts, pattern) / lengths
        sine = step * tolerance / lengths
        lower = alignment * np.sqrt(1 - sine**2) - sine * np.sqrt(np.maximum(0, 1 - alignment**2))
        return cls(step, pattern.astype(np.float32), float(lower.min()) - 0.02)

    def possible(self, region, bounds, reduced):
        key = bounds, self.step
        if key not in reduced:
            reduced[key] = block_sums(region, self.step)
        scores = cv2.matchTemplate(reduced[key], self.pattern, cv2.TM_CCOEFF_NORMED)
        return cv2.minMaxLoc(scores)[1] >= self.minimum


class MenuTemplates:
    def __init__(self):
        self.folder = asset_folder() / "menus"
        self.rules = json.loads((self.folder / "rules.json").read_text())
        self.shape = None
        self.scaled = {}
        self.probes = {}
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
            self.probes.clear()
            self.scores.clear()
            self.popup = None
            self.shape = h, w
        sx, sy = w / 1920, h / 1080
        regions = {}
        reduced = {}
        for file, group, (x, y, width, height), label, tap in self.rules:
            if groups is not None and group not in groups:
                continue
            threshold = 0.90 if group == "result" and label.startswith("rank-") else 0.75
            if file not in self.scaled:
                image = read_image(self.folder / file)
                self.scaled[file] = self.scale(image, w, h) if image is not None else None
            template = self.scaled[file]
            if template is None:
                continue
            left, top = int(x * sx), int(y * sy)
            region = frame[top : top + int(height * sy), left : left + int(width * sx)]
            if region.shape[0] < template.shape[0] or region.shape[1] < template.shape[1]:
                continue
            bounds = x, y, width, height
            if bounds not in regions:
                regions[bounds] = pixel_digest(region)
            digest = regions[bounds]
            cached = self.scores.get(file)
            if cached is None or cached[0] != digest:
                if file not in self.probes:
                    self.probes[file] = CorrelationBound.build(template, threshold) if region.size >= 30000 else None
                probe = self.probes[file]
                score = 0
                if probe is None or probe.possible(region, bounds, reduced):
                    score, _ = self.best_match(region, template)
                self.scores[file] = digest, score
            else:
                score = cached[1]
            if score <= threshold:
                continue
            point = (tap[0] / 1920, tap[1] / 1080) if tap else None
            if group == "overlay":
                point = self.popup_center(frame, file, region, left, top)
            return MenuMatch(group, label, point)
        return None
