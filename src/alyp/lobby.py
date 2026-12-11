import re
import unicodedata
from dataclasses import dataclass
from math import ceil

import cv2

from ._vision_native import connection_panel as connection_panel
from ._vision_native import same_canvas
from .images import pixel_digest
from .resources import available_cpu_count
from .settings import BRAWL_BALL, DEFAULT_TROPHY_REGION, DUO_SHOWDOWN, SOLO_SHOWDOWN, TRIO_SHOWDOWN


def normalize(value):
    text = unicodedata.normalize("NFKD", value.casefold())
    return " ".join(
        re.findall(r"[a-z0-9]+", "".join(c for c in text if not unicodedata.combining(c)))
    )


@dataclass(frozen=True, slots=True)
class Word:
    text: str
    point: tuple
    bounds: tuple | None = None


class Reader:
    def __init__(self, threads=2):
        self.threads = min(3, threads, available_cpu_count())
        self.vision_provider = None
        self.accelerator = None
        self.release()

    def use_provider(self, provider):
        if provider != self.vision_provider:
            self.vision_provider = provider
            self.accelerator = provider if provider in ("CUDAExecutionProvider", "DmlExecutionProvider") else None
            if provider == "CUDAExecutionProvider":
                import onnxruntime as runtime

                available = runtime.get_available_providers()
                if provider not in available:
                    self.accelerator = "DmlExecutionProvider" if "DmlExecutionProvider" in available else None
            self.engine = None

    def release(self):
        self.engine = None
        self.previous = None
        self.signature = None
        self.words = ()
        self.trophy_key = self.trophy_value = None

    def suspend(self, low_memory):
        if self.previous is not None:
            self.signature = self.previous.shape, pixel_digest(self.previous)
            self.previous = None
        if low_memory:
            self.engine = None

    def read(self, image):
        h, w = image.shape[:2]
        small = (
            cv2.resize(image, (1100, max(1, round(h * 1100 / w))))
            if w > 1100
            else image
        )
        if self.previous is not None and same_canvas(self.previous, small):
            return self.words
        if self.signature is not None:
            shape, digest = self.signature
            self.signature = None
            if small.shape == shape and pixel_digest(small) == digest:
                self.previous = small.copy() if small is image else small
                return self.words
        self.words = self._recognize(small)
        self.previous = small.copy() if small is image else small
        return self.words

    def read_trophy_region(self, image, region):
        h, w = image.shape[:2]
        left, top, right, bottom = region
        x, y = int(left * w), int(top * h)
        crop = image[y:ceil(bottom * h), x:ceil(right * w)]
        ch, cw = crop.shape[:2]
        key = (region, w, h, pixel_digest(crop))
        if key != self.trophy_key:
            scale = min(3, 1440 / h, 960 / cw)
            zoom = cv2.resize(crop, (max(1, round(cw * scale)), max(1, round(ch * scale))))
            zh, zw = zoom.shape[:2]
            margin = 16
            padded = cv2.copyMakeBorder(zoom, margin, margin, margin, margin, cv2.BORDER_CONSTANT)
            dx, dy = cw / (w * zw), ch / (h * zh)
            area = (x / w - margin * dx, y / h - margin * dy,
                    padded.shape[1] * dx, padded.shape[0] * dy)
            words = self._recognize(padded, area)
            self.trophy_value = trophy_count(words, region)
            self.trophy_key = key
        return self.trophy_value

    def _recognize(self, image, area=(0, 0, 1, 1)):
        from .ocr import INFERENCE_ERRORS, LobbyOCR

        try:
            if self.engine is None:
                self.engine = LobbyOCR(self.threads, self.accelerator) if self.accelerator else LobbyOCR(self.threads)
            rows, _ = self.engine(image)
        except INFERENCE_ERRORS:
            if self.accelerator is None:
                raise
            self.accelerator = None
            self.engine = None
        if self.engine is None:
            self.engine = LobbyOCR(self.threads)
            rows, _ = self.engine(image)
        words = []
        h, w = image.shape[:2]
        left, top, width, height = area
        for corners, text, confidence in rows or ():
            if float(confidence) >= 0.55:
                xs, ys = zip(*corners)
                point = left + width * sum(xs) / (4 * w), top + height * sum(ys) / (4 * h)
                bounds = (left + width * min(xs) / w, top + height * min(ys) / h,
                          left + width * max(xs) / w, top + height * max(ys) / h)
                words.append(Word(normalize(text), point, bounds))
        return tuple(words)


def find(words, values, bounds=(0, 0, 1, 1)):
    x1, y1, x2, y2 = bounds
    return next(
        (
            w
            for w in words
            if w.text in values and x1 <= w.point[0] <= x2 and y1 <= w.point[1] <= y2
        ),
        None,
    )


def match_intro(words):
    countdown = (0.73, 0.81, 1, 1)
    if find(words, ("match starts in", "le match commence dans"), countdown) or (
        find(words, ("match", "le match"), countdown)
        and find(words, ("starts in", "commence dans"), countdown)
    ):
        return True
    center = [word for word in words if word.bounds and 0.38 <= word.point[0] <= 0.62]
    for title in center:
        x, y = title.point
        left, top, right, bottom = title.bounds
        if not 0.40 <= y <= 0.53 or bottom - top < 0.026:
            continue
        width = right - left
        if (title.text == "vs" and width >= 0.035) or (
            width >= 0.28 and title.text in ("brawl", "braw1", "brawi", "braw", "combat")
        ):
            return True
        if width >= 0.10 and any(
            y + 0.04 <= subtitle.point[1] <= y + 0.12
            and abs(subtitle.point[0] - x) <= 0.08
            and subtitle.bounds[2] - subtitle.bounds[0] >= 0.14
            and re.search(r"[a-z]{3}", subtitle.text)
            for subtitle in center
        ):
            return True
    return False


def respawn_prompt(words):
    return any(
        0.40 <= word.point[0] <= 0.60 and 0.30 <= word.point[1] <= 0.49
        and re.fullmatch(r"(?:back\s*in|respawning in|retour dans|reapparition dans)(?:\s*\d{1,2})?", word.text)
        for word in words
    )


CONNECTION_MESSAGES = (
    "connectionlost", "lostconnection", "idledisconnect", "connexionperdue", "pertedeconnexion",
    "pleasetrylogginginagain", "veuillezvousreconnecter",
)
LOGIN_BUTTONS = (
    "retrylogin", "reessayerlaconnexion", "sereconnecter", "reessayer", "reconnect",
    "reload", "reconnexion", "recharger",
)


def login_dialog(words):
    dialog = [word for word in words if 0.2 <= word.point[0] <= 0.78 and 0.30 <= word.point[1] <= 0.72]
    if not match_label(dialog, CONNECTION_MESSAGES):
        return False, None
    return True, match_label((word for word in dialog if word.point[1] >= 0.49), LOGIN_BUTTONS)


def following_on_line(first, words, overlap_chars=0.5):
    if first.bounds is None:
        return
    previous = first
    for word in words:
        if not word.text or word.bounds is None or word.bounds[0] <= first.bounds[0]:
            continue
        x1, y1, x2, y2 = previous.bounds
        left, top, _, bottom = word.bounds
        height = max(y2 - y1, bottom - top)
        if height <= 0 or min(y2, bottom) - max(y1, top) < 0.65 * height:
            continue
        width = (x2 - x1) / len(previous.text)
        if not -overlap_chars * width <= left - x2 <= 2.5 * width:
            break
        yield word
        previous = word


def match_label(words, keys):
    candidates = []
    for word in words:
        title = word.text.replace(" ", "")
        if title in keys:
            return word
        if title and word.bounds:
            candidates.append(word)
    ordered = None
    for first in candidates:
        prefix = first.text.replace(" ", "")
        if not any(key.startswith(prefix) for key in keys):
            continue
        if ordered is None:
            ordered = sorted(candidates, key=lambda word: word.bounds[0])
        for word in following_on_line(first, ordered):
            prefix += word.text.replace(" ", "")
            if prefix in keys:
                return first
            if not any(key.startswith(prefix) for key in keys):
                break
    return None


def game_mode_title(words):
    if match_label(words, ("brawlball",)):
        return BRAWL_BALL
    return showdown_title(words)


def friendly_lobby(words):
    heading = (word for word in words if 0.25 <= word.point[0] <= 0.75 and 0.12 <= word.point[1] <= 0.35)
    return bool(match_label(heading, ("friendlybattle", "combatamical")))


def brawler_name(words, desired, bounds, *, skin=False):
    key = normalize(desired).replace(" ", "")
    if not key:
        return None
    left, top, right, bottom = bounds
    labels = [word for word in words if left <= word.point[0] <= right and top <= word.point[1] <= bottom]
    exact = match_label(labels, (key,))
    if exact or not skin:
        return exact
    for word in labels:
        if word.text.endswith(" " + key) or len(key) >= 4 and word.text.replace(" ", "").endswith(key):
            return word
    return None


COLLECTION = ("brawlers", "combattants", "brawler collection", "collection de combattants")
SEARCH = ("search", "rechercher", "search brawlers", "rechercher un combattant")
RESULTS = {
    "victory": "win",
    "victoire": "win",
    "defeat": "loss",
    "defaite": "loss",
    "draw": "draw",
    "egalite": "draw",
    "match nul": "draw",
}
BUTTONS = (
    "continue",
    "proceed",
    "continuer",
    "suivant",
    "next",
    "exit",
    "quitter",
    "passer",
    "skip",
    "collect",
    "recuperer",
    "reclamer",
    "claim",
    "ok",
)


def trophy_count(words, region):
    left, top, right, bottom = region
    values = [
        (w.point, int(w.text.replace(" ", "")))
        for w in words
        if left <= w.point[0] <= right
        and top <= w.point[1] <= bottom
        and re.fullmatch(r"[0-9]{1,5}|[0-9]{1,2} [0-9]{3}", w.text)
    ]
    if len(values) == 1:
        (x, _), counter = values[0]
        if region == DEFAULT_TROPHY_REGION and 0.52 <= x <= 0.61 and 1 <= counter <= 11:
            return None
        return counter
    if region == DEFAULT_TROPHY_REGION and len(values) == 2:
        ((x, y), counter), ((badge_x, badge_y), badge) = sorted(values)
        if (
            0.44 <= x <= 0.55
            and 0.52 <= badge_x <= 0.61
            and 0.04 <= badge_x - x <= 0.14
            and abs(y - badge_y) <= 0.04
            and 1 <= badge <= 11
        ):
            return counter
    return None


def result_of(words, *, showdown=False):
    for word in words:
        if word.point[1] > 0.55:
            continue
        if word.text in RESULTS:
            return RESULTS[word.text]
        text = word.text
        if text in ("rank", "rang", "classement") and word.bounds:
            ordered = sorted((w for w in words if w.bounds and w.point[1] <= 0.55), key=lambda w: w.bounds[0])
            number = next(following_on_line(word, ordered), None)
            if number:
                text += number.text
        rank = re.fullmatch(r"(?:rank|rang|classement)\s*(\d{1,2})", text)
        if rank and int(rank[1]) > 0:
            return f"rank-{int(rank[1])}"
        if showdown and 0.02 <= word.point[0] <= 0.30 and word.point[1] <= 0.15:
            clipped = re.fullmatch(r"(?:ank|nk|k)\s*(10|[1-9])", text)
            if clipped and find(words, ("exit", "quitter"), (0.75, 0.80, 1, 1)):
                return f"rank-{clipped[1]}"
    return None


SHOWDOWN_TITLES = {
    f"{head}{tail}": mode
    for group, mode in (("solo", SOLO_SHOWDOWN), ("duo", DUO_SHOWDOWN), ("trio", TRIO_SHOWDOWN))
    for head, tail in ((group, "showdown"), ("showdown", group), ("survivant", group))
}


def showdown_title(words):
    modes = {SHOWDOWN_TITLES[title] for word in words if (title := word.text.replace(" ", "")) in SHOWDOWN_TITLES}
    ordered = None
    for label in words:
        head, _, suffix = label.text.partition(" ")
        if not label.bounds or head not in ("solo", "duo", "trio", "showdown", "survivant"):
            continue
        if ordered is None:
            ordered = sorted((word for word in words if word.bounds), key=lambda word: word.bounds[0])
        following = next(following_on_line(label, ordered, len(suffix) + 0.5), None)
        if following and (not suffix or (following.text.startswith(suffix) and following.bounds[0] < label.bounds[2])):
            mode = SHOWDOWN_TITLES.get(head + following.text)
            if mode:
                modes.add(mode)
    return next(iter(modes)) if len(modes) == 1 else None


def collection_heading(words):
    return any(
        0 <= word.point[0] <= 0.65
        and 0 <= word.point[1] <= 0.15
        and re.sub(r"\s*\d+\s+\d+$", "", word.text) in COLLECTION
        for word in words
    )


class Lobby:
    def __init__(self):
        self.phase = "home"
        self.selected = None
        self.pending = None
        self.at = float("-inf")
        self.phase_since = 0.0
        self.target = None
        self.selection_started = None

    @property
    def selecting(self):
        return self.phase != "home"

    def returned_home(self, play, desired, now):
        if (
            play
            and self.phase == "return"
            and self.pending == desired
            and now - self.phase_since <= 18
        ):
            self.selected = self.pending
            self.pending = None
            self.phase = "home"
            self.selection_started = None

    def confirmation(self, words, desired, header):
        if header or self.phase not in ("confirm", "home"):
            return None
        button = find(words, ("select", "selectionner", "choisir"), (0, 0.65, 0.42, 1))
        if button and (
            brawler_name(words, desired, (0, 0.02, 0.85, 0.48))
            or self.phase == "confirm" and brawler_name(words, desired, (0.04, 0.12, 0.45, 0.27), skin=True)
        ):
            return button
        return None

    def act(self, words, desired, now, *, outcome=None, template=lambda group: None, keyboard_visible=None):
        if self.target != desired:
            self.target = desired
            self.selection_started = None
            self.phase = "home"
            self.pending = None
        if (
            self.selection_started is not None
            and self.selected != desired
            and now - self.selection_started >= 35
        ):
            raise ValueError(
                f"Could not select {desired}. Return to the brawler lobby and try again."
            )
        if now - self.at < 1.2:
            return "Waiting", None, None
        if self.phase not in ("home", "list") and now - self.phase_since > 18:
            self.phase = "home"
            self.pending = None
        play = find(words, ("play", "jouer"), (0.53, 0.62, 1, 1))
        if play and not outcome:
            if desired and self.selected != desired:
                if self.selection_started is None:
                    self.selection_started = now
                if self.phase == "list" and now - self.phase_since < 3:
                    return "Opening brawlers", None, None
                button = find(words, COLLECTION, (0, 0.18, 0.4, 0.8))
                if button:
                    self.phase = "list"
                    self.phase_since = now
                    x, y = button.point
                    return self.action(now, "Choose a brawler", (x, max(0.18, y - 0.045)))
                return "Brawlers button not found", None, None
            self.phase = "home"
            return self.action(now, "Start match", play.point)
        if desired and not outcome:
            header = collection_heading(words)
            if confirm := self.confirmation(words, desired, header):
                self.pending, self.phase = desired, "return"
                self.phase_since = now
                self.selection_started = (
                    now if self.selection_started is None else self.selection_started
                )
                return self.action(now, "Confirm brawler", confirm.point)
            retry_card = self.phase == "confirm" and now - self.phase_since >= 2.4
            if (self.phase in ("home", "list") or retry_card) and (
                header or template("brawler-list")
            ):
                self.phase = "list"
                if self.selection_started is None:
                    self.selection_started = now
                card = brawler_name(words, desired, (0.02, 0.16, 0.98, 0.95))
                if card:
                    return self.open_card(now, desired, card)
                button = find(words, SEARCH, (0.55, 0, 1, 0.15))
                icon = template("brawler-search") if button is None else None
                if button or icon:
                    self.phase = "search"
                    self.phase_since = now
                    return self.action(
                        now, "Search for brawler", button.point if button else icon[1]
                    )
            if self.phase == "search":
                field = find(words, SEARCH, (0, 0, 1, 0.18))
                keyboard = find(
                    words, ("space", "espace", "english us", "francais"), (0.2, 0.75, 0.8, 1)
                ) and find(words, ("123", "done", "ok", "search"), (0, 0.75, 1, 1))
                if keyboard or (field and not header and not template("brawler-list")) or (
                    keyboard_visible and keyboard_visible()
                ):
                    self.phase = "filtered"
                    self.phase_since = now
                    return self.action(now, "Enter name", None, desired)
            if self.phase == "filtered":
                card = brawler_name(words, desired, (0.02, 0.16, 0.98, 0.85))
                if card:
                    return self.open_card(now, desired, card)
        state, point, text = self.dismiss(words, now, result_known=outcome is not None)
        if point is None and self.phase == "confirm":
            return f"Verifying {desired}", None, None
        return state, point, text

    def dismiss(self, words, now, *, result_known=False):
        if now - self.at < 1.2:
            return "Waiting", None, None
        again = find(words, ("play again", "rejouer"))
        button = (
            find(words, BUTTONS, (0, 0.5, 1, 1)) if result_known or result_of(words) or again else None
        )
        if button:
            return self.action(now, "Dismiss results", button.point)
        return "Reading menu", None, None

    def open_card(self, now, desired, card):
        self.phase = "confirm"
        self.phase_since = now
        self.selected = None
        return self.action(now, desired, card.point)

    def action(self, now, label, point, text=None):
        self.at = now
        return label, point, text
