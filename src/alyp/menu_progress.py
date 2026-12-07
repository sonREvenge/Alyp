import sqlite3
import time
from copy import copy
from uuid import uuid4

import cv2

from .history import WIN_OUTCOMES
from .lobby import (
    Lobby,
    collection_heading,
    find,
    friendly_lobby,
    game_mode_title,
    login_dialog,
    match_intro,
    respawn_prompt,
    result_of,
    showdown_title,
    trophy_count,
)
from .settings import SHOWDOWN_MODES, TRIO_SHOWDOWN, brawler_key

PLAYER_REACQUIRE_SECONDS = 0.18
INTRO_SCAN_INTERVAL = 0.20
RESULT_SCREEN_GRACE_SECONDS = 8
REWARD_HOLD_SECONDS = 8
MENU_PROCEED = (1660 / 1920, 980 / 1080)
MENU_BACK = (100 / 1920, 60 / 1080)
MENU_SCAN_INTERVAL = 0.65
COMBAT_MENU_SCAN_INTERVAL = 3
MENU_PROCEED_DELAY = 8


def hold_reward(touch, point, device, package, stop, interrupted):
    expires = time.monotonic() + REWARD_HOLD_SECONDS
    check_focus = 0
    pressed = False
    try:
        while not interrupted():
            now = time.monotonic()
            if now >= expires:
                break
            if now >= check_focus:
                if not device.game_visible(package, cancel=interrupted):
                    break
                now = time.monotonic()
                if now >= expires:
                    break
                check_focus = now + 0.5
            if interrupted():
                break
            touch.hold(point, (0, 0))
            pressed = True
            stop.wait(0.2)
    finally:
        touch.release_attack()
    return time.monotonic() if pressed else None


def tap_reward(touch, point, stop, interrupted):
    finished_at = None
    for _ in range(8):
        if interrupted():
            break
        if touch.supports_hold:
            try:
                touch.hold(point, (0, 0))
                stop.wait(0.05)
            finally:
                touch.release_attack()
        else:
            touch.press(point, 0.05)
        finished_at = time.monotonic()
        stop.wait(0.1)
    return finished_at


class MenuProgress:
    def __init__(self, reader, settings, matches, selection_confirmed=lambda _: False, on_history_busy=None):
        self.reader = reader
        self.settings = settings
        self.matches = matches
        self.lobby = Lobby()
        self.trophy_sample = None
        self.after_match_sample = None
        self.in_lobby = False
        self.friendly_target_blocked = False
        self.game_mode = settings.game_mode
        self.friendly_match = False
        self.showdown_hud = False
        self.rematch = None
        self.result_seen = float("-inf")
        self.last_read = self.next_scan = float("-inf")
        self.next_menu_capture = float("-inf")
        self.reconnecting = False
        self.ocr_ms = None
        self.reset_intro()
        self.last_player_frame = None
        self.player_phase = None
        self.next_login_retry = float("-inf")
        self.last_progress = None
        self.screen = None
        self.screen_at = float("-inf")
        self.idle_at = float("-inf")
        self.idle_checks = 0
        self.result_screen_at = None
        self.rematch_started = None
        self.restart_requested = False
        self.action = self.outcome = None
        self.state = "Reading menu"
        self.templates = None
        self.selection = None
        self.manual_index = None
        self.selection_confirmed = selection_confirmed
        self.on_history_busy = on_history_busy

    def _save(self, operation, *args, **kwargs):
        try:
            return operation(*args, **kwargs)
        except sqlite3.OperationalError as error:
            code = getattr(error, "sqlite_errorcode", 0) & 255
            if code not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) or self.on_history_busy is None:
                raise
        self.on_history_busy()
        return operation(*args, **kwargs)

    @property
    def waiting_for_selection(self):
        return (
            not self.matches.complete
            and self.matches.entry.manual_selection
            and self.manual_index != self.matches.index
        )

    def reset_lobby(self):
        self.showdown_hud = False
        self.friendly_target_blocked = False
        self.lobby = Lobby()
        self.reset_intro()
        self.last_player_frame = self.player_phase = None
        self.last_progress = None
        self.screen = None
        self.screen_at = self.idle_at = float("-inf")
        self.idle_checks = 0
        self.result_screen_at = self.rematch_started = None
        self.restart_requested = False
        self.selection = None
        self.trophy_sample = self.rematch = None
        self.after_match_sample = None
        self.manual_index = None

    def reset_intro(self):
        self.intro_pending = False
        self.intro_clear_at = None
        self.last_intro_read = float("-inf")
        self.retry_without_ocr = False

    @property
    def showdown(self):
        return self.game_mode in SHOWDOWN_MODES or (self.game_mode == "auto" and self.showdown_hud)

    def showdown_in_battle(self, labels):
        if self.game_mode == "auto" and {"player", "power_cube"} <= labels and "ball" not in labels:
            self.showdown_hud = True
        return self.showdown

    def read_words(self, frame):
        started = time.perf_counter()
        words = self.reader.read(frame)
        self.ocr_ms = round((time.perf_counter() - started) * 1000, 2)
        return words

    def read_trophies(self, frame, words):
        region = self.settings.trophy_region
        value = trophy_count(words, region)
        if value is None and frame is not None:
            started = time.perf_counter()
            value = self.reader.read_trophy_region(frame, region)
            self.ocr_ms += round((time.perf_counter() - started) * 1000, 2)
        return value

    def note_intro(self, words):
        if self.game_mode == "auto":
            hud = " ".join(w.text for w in words if w.point[0] < 0.35 and w.point[1] < 0.18)
            if any(label in hud for label in ("teams left", "brawlers left", "equipes restantes", "survivants restants")):
                self.showdown_hud = True
        if not match_intro(words):
            return False
        if self.settings.game_mode == "auto":
            title = game_mode_title([w for w in words if 0.35 <= w.point[0] <= 0.65 and 0.35 <= w.point[1] <= 0.58])
            if title:
                self.game_mode = title
        self.intro_pending = True
        self.intro_clear_at = None
        return True

    def wait_for_intro(self, frame, captured_at, *, replay=False):
        if self.matches.start is not None:
            return False
        if self.retry_without_ocr:
            self.retry_without_ocr = False
            return False
        if captured_at - self.last_intro_read >= INTRO_SCAN_INTERVAL:
            found = self.note_intro(self.read_words(frame))
            finished = captured_at if replay else time.monotonic()
            if not found and self.intro_pending:
                if self.intro_clear_at is None:
                    self.intro_clear_at = captured_at
                elif captured_at - self.intro_clear_at >= INTRO_SCAN_INTERVAL:
                    self.reset_intro()
            self.last_intro_read = finished
            self.retry_without_ocr = not self.intro_pending and finished - captured_at >= self.settings.max_frame_age
        return self.intro_pending

    def menu_templates(self):
        if self.templates is None:
            from .menu_templates import MenuTemplates

            self.templates = MenuTemplates()
        return self.templates

    def classify(self, frame, now, *, combat=False, player_visible=False):
        interval = (
            COMBAT_MENU_SCAN_INTERVAL
            if combat and self.matches.start is not None and self.screen is None
            else MENU_SCAN_INTERVAL
        )
        if frame is not None and now - self.screen_at >= interval:
            self.screen = self.menu_templates().find(frame)
            self.screen_at = now
        if self.screen and self.screen.label == "Exit Showdown" and (player_visible or self.friendly_match):
            return None
        return self.screen

    def idle_reconnect(self, frame, now, *, recognized=False):
        if recognized:
            self.idle_checks = 0
            self.idle_at = now
            return 0
        if frame is None or now - self.idle_at < 2.8:
            return 0
        self.idle_at = now
        h, w = frame.shape[:2]
        region = frame[400 * h // 1080:675 * h // 1080, 460 * w // 1920:1460 * w // 1920]
        matches = 0
        if region.size:
            threshold = region.shape[0] * region.shape[1] * 75_000 / (1000 * 275)
            hsv = cv2.cvtColor(region, cv2.COLOR_BGR2HSV)
            matches = sum(
                cv2.countNonZero(cv2.inRange(hsv, (0, 0, 0), bound)) > threshold
                for bound in ((10, 22, 42), (10, 22, 90), (118, 66, 46))
            )
        self.idle_checks = self.idle_checks + 1 if matches else 0
        return matches if self.idle_checks >= 3 else 0

    def dismiss_obstruction(self, label, point, touch, can_act, now):
        self.selection = self.trophy_sample = None
        self.state = label
        if point is None or now - self.lobby.at < 1:
            return
        if not can_act():
            self.state = "Menu input suspended"
            return
        self.lobby.at = now
        self.next_scan = now + 1
        self.action = (point, None)
        if touch:
            touch.tap(point)
            self.next_menu_capture = time.monotonic() + 0.35

    def player_seen(self, captured_at):
        self.friendly_target_blocked = False
        self.last_player_frame = self.last_progress = captured_at
        self.idle_checks = 0
        self.player_phase = None
        self.result_seen = float("-inf")
        self.result_screen_at = self.rematch_started = None

    def evaluate(
        self, frame, device, touch, can_act, now, captured_at=None, open_reward=None,
        *, cancel=None, connection_suspected=False,
    ):
        self.action = self.outcome = None
        self.match_requested = False
        self.in_lobby = False
        self.intro_clear_at = None
        if (
            not (connection_suspected or self.reconnecting or self.lobby.selecting)
            and self.matches.start is not None
            and self.last_player_frame is not None and captured_at is not None
            and 0 < captured_at - self.last_player_frame < PLAYER_REACQUIRE_SECONDS
        ):
            self.state = "Locating player"
            self.player_phase = "waiting-player"
            self.ocr_ms = None
            return False
        if self.player_phase == "waiting-player" or (connection_suspected and self.player_phase):
            self.player_phase = None
            self.state = "Reading menu"
        if now < self.next_scan or (
            captured_at is not None and captured_at < self.next_menu_capture
        ):
            return False
        self.next_scan = now + MENU_SCAN_INTERVAL
        previous_trophies = self.after_match_sample
        self.after_match_sample = None
        self.friendly_target_blocked = False
        self.player_phase = None
        screen = self.classify(frame, now)
        group = screen.group if screen else None
        words = None
        if (
            group == "exit" and screen.point == MENU_BACK and self.lobby.phase in ("confirm", "home")
            and not (self.matches.complete or self.reconnecting or self.waiting_for_selection)
            and self.matches.entry.brawler
        ):
            self.last_read = now
            words = self.read_words(frame)
            if self.lobby.confirmation(words, self.matches.entry.brawler, collection_heading(words)):
                screen = group = None
        if group == "result":
            if self.result_screen_at is None:
                self.result_screen_at = now
            elif now - self.result_screen_at >= 35 and can_act():
                self.restart_requested = True
                return False
        else:
            self.result_screen_at = None
        if self.rematch_started is not None:
            if screen and group not in ("result", "passive"):
                self.rematch_started = None
            elif now - self.rematch_started >= 25 and can_act():
                self.restart_requested = True
                return False
        if screen:
            self.idle_reconnect(frame, now, recognized=True)
        if self.last_progress is None or screen:
            self.last_progress = now
        if group in ("exit", "overlay", "daily", "drop", "hold", "passive"):
            if group in ("drop", "hold") and open_reward is not None:
                self.state = screen.label
                if now - self.lobby.at >= 1 and can_act():
                    finished_at = open_reward(group, screen.point)
                    if finished_at is not None:
                        self.lobby.at = finished_at
                        self.next_menu_capture = finished_at + 0.35
                        self.action = (screen.point, None)
                return False
            point = None if group == "hold" else screen.point
            self.dismiss_obstruction(screen.label, point, touch, can_act, now)
            return False
        if group in ("collection", "search") and (
            self.matches.complete or self.reconnecting or (
                not self.waiting_for_selection and not self.matches.entry.brawler
            )
        ):
            self.dismiss_obstruction("Close brawler selection", MENU_BACK, touch, can_act, now)
            return False
        if words is None:
            self.last_read = now
            words = self.read_words(frame)
        disconnected, retry = login_dialog(words)
        if disconnected:
            self.idle_checks = 0
            self.trophy_sample = None
            if not self.reconnecting:
                self.reset_lobby()
                self.reconnecting = True
            self.state = "Brawl Stars connection lost"
            if retry and now >= self.next_login_retry and can_act():
                sent_at = now
                if touch:
                    touch.tap(retry.point)
                    sent_at = time.monotonic()
                    self.next_menu_capture = sent_at + 0.35
                self.action = (retry.point, None)
                self.next_login_retry = sent_at + 5
                self.state = "Retrying Brawl Stars login"
            return False
        if not screen:
            idle_rounds = self.idle_reconnect(frame, now, recognized=bool(words) and not connection_suspected)
            if idle_rounds:
                self.state = "Reconnecting after idle"
                for _ in range(idle_rounds):
                    for x, y in ((463, 633), (553, 628), (565, 650)):
                        if not can_act():
                            return False
                        point = (x / 1920, y / 1080)
                        if touch:
                            touch.tap(point)
                        self.action = (point, None)
                self.last_progress = now
                self.next_menu_capture = (time.monotonic() if touch else now) + 0.35
                return False
        outcome = screen.label if group == "result" else result_of(words, showdown=self.showdown) if not screen else None
        if (
            not screen and outcome is None and not (self.reconnecting or connection_suspected)
            and not self.matches.complete and self.matches.start is None and self.note_intro(words)
        ):
            self.last_progress = now
            self.state = "Waiting for match to start"
            self.player_phase = "match-intro"
            return False
        if not screen and outcome is None and not self.reconnecting and self.matches.start is not None and respawn_prompt(words):
            self.last_progress = now
            self.state = "Waiting to respawn"
            self.player_phase = "respawning"
            return False
        home = find(words, ("play", "jouer"), (0.53, 0.62, 1, 1)) if group in (None, "lobby") else None
        self.in_lobby = home is not None and outcome is None
        if self.in_lobby:
            self.showdown_hud = False
            self.last_progress = now
            self.reset_intro()
        else:
            self.trophy_sample = None
            if outcome is None and collection_heading(words):
                self.lobby.selected = self.manual_index = None
                if self.lobby.phase == "return":
                    self.lobby.pending = None
                    self.lobby.phase = "list"
        continuing_result = (
            outcome is None and not self.in_lobby and self.matches.start is None
            and now - self.result_seen <= RESULT_SCREEN_GRACE_SECONDS
        )
        known_transition = outcome or continuing_result
        if self.reconnecting:
            if self.in_lobby:
                self.reconnecting = False
                self.matches.discard_battle()
            elif not known_transition:
                self.state = "Reconnecting to Brawl Stars"
                return False
        recorded_battle = self.matches.start is not None
        result_mode = showdown_title(words) if outcome and not self.in_lobby else None
        if outcome in ("rank-1", "rank-2", "rank-3", "rank-4") and (
            result_mode or self.game_mode
        ) == TRIO_SHOWDOWN:
            outcome = f"trio-{outcome}"
        self.outcome = outcome
        if self.in_lobby:
            self.result_seen = float("-inf")
        elif outcome:
            self.result_seen = now
        finished_index = self.matches.index
        if not self.matches.complete and (outcome or self.in_lobby):
            self._save(self.matches.finish, outcome or "unknown", now, game_mode=result_mode)
        friendly = self.in_lobby and friendly_lobby(words)
        if self.in_lobby:
            self.friendly_match = friendly
        if self.in_lobby and self.lobby.selected and self.matches.pending_trophies is not None:
            match_id, brawler = self.matches.pending_trophies
            if friendly or brawler_key(self.lobby.selected) != brawler_key(brawler):
                self.matches.pending_trophies = None
            else:
                value = self.read_trophies(frame, words)
                first_seen = previous_trophies[1] if previous_trophies and previous_trophies[0] == match_id else now
                if value is not None and previous_trophies == (match_id, first_seen, value) and can_act():
                    self._save(self.matches.confirm_trophies_after_match, value)
                    if not self.matches.complete and brawler_key(self.matches.entry.brawler) == brawler_key(brawler):
                        self.trophy_sample = self.matches.index, value
                elif now - first_seen >= 3:
                    self.matches.pending_trophies = None
                else:
                    self.after_match_sample = match_id, first_seen, value
                    self.state = "Reading post-match trophies"
                    return False
        returning = self.matches.complete
        if returning and self.in_lobby:
            self.state = "Queue complete"
            return True
        entry = None if returning else self.matches.entry
        self.friendly_target_blocked = bool(friendly and entry.trophies and not (entry.matches or entry.wins))
        if self.friendly_target_blocked:
            self.trophy_sample = self.selection = None
            self.state = "Friendly battles do not award trophies. Use a match or win target."
            return False
        if self.in_lobby or returning:
            self.rematch = None
        elif (
            self.settings.play_again_on_win
            and not self.reconnecting
            and outcome in WIN_OUTCOMES
            and recorded_battle
            and finished_index == self.matches.index
            and not entry.trophies
            and not self.waiting_for_selection
            and self.matches.playing_requested_brawler
        ):
            self.rematch = (finished_index, now)
        allowed = can_act()
        if not (self.waiting_for_selection and allowed and self.in_lobby):
            self.selection = None
        if self.waiting_for_selection and not known_transition:
            self.trophy_sample = None
            self.state = f"Select {entry.brawler} in Brawl Stars"
            if not (allowed and self.in_lobby):
                return False
            if self.selection is None:
                self.selection = {"id": uuid4().hex, "brawler": entry.brawler}
            if not self.selection_confirmed(self.selection["id"]):
                return False
            self.manual_index = self.matches.index
            self.lobby.selected = entry.brawler
            self.selection = None
        if entry is not None and allowed and not outcome:
            self.lobby.returned_home(home, entry.brawler, now)
        if (
            self.in_lobby
            and not friendly
            and (not entry.brawler or brawler_key(self.lobby.selected or "") == brawler_key(entry.brawler))
            and (entry.trophies or entry.brawler and not self.matches.trophy_recorded)
        ):
            value = self.read_trophies(frame, words)
            sample = (self.matches.index, value)
            if value is None or sample != self.trophy_sample:
                self.trophy_sample = sample
                if entry.trophies or value is not None:
                    self.state = (
                        "Cannot read trophies. Check the trophy counter region in Settings."
                        if value is None else "Reading trophies"
                    )
                    return False
            elif allowed and can_act():
                previous_index = self.matches.index
                completed = self._save(self.matches.record_trophies, value, check_goal=True)
                if self.matches.index != previous_index:
                    self.trophy_sample = None
                    if completed:
                        self.state = "Queue complete"
                    return completed
        else:
            self.trophy_sample = None
        if allowed:
            lobby = copy(self.lobby)
            command_options = {"cancel": cancel} if cancel is not None else {}
            again = (
                find(words, ("play again", "rejouer"), (0, 0.5, 1, 1))
                if self.rematch
                and self.rematch[0] == self.matches.index
                and now - self.rematch[1] <= 8
                and now - self.lobby.at >= (3 if group == "result" else 1.2)
                else None
            )
            if again or (
                group == "result" and self.rematch and self.rematch[0] == self.matches.index
                and now - self.lobby.at >= 3
            ):
                point = (1300 / 1920, 990 / 1080) if group == "result" else again.point
                self.state, point, text = lobby.action(now, "Play again after win", point)
            elif group == "result":
                self.state = "Dismiss results"
                point, text = None, None
                if self.rematch_started is None and now - lobby.at >= 3:
                    self.state, point, text = lobby.action(now, self.state, screen.point)
            elif returning or continuing_result or self.reconnecting:
                self.state, point, text = lobby.dismiss(words, now, result_known=bool(known_transition))
            else:

                def template(group):
                    groups = ("collection",) if group == "brawler-list" else ("search",)
                    match = self.menu_templates().find(frame, groups) if frame is not None else None
                    return (match.label, match.point) if match else None

                self.state, point, text = lobby.act(
                    words if group != "lobby" or home else (),
                    "" if entry.manual_selection else entry.brawler,
                    now,
                    outcome=outcome,
                    template=template,
                    keyboard_visible=(
                        lambda: device.keyboard_visible(self.settings.package, **command_options)
                    ) if device else None,
                )
                if group == "lobby" and not home:
                    self.state = screen.label
            if (
                frame is not None and not screen and not outcome and not home and not self.lobby.selecting
                and not connection_suspected and point is None and text is None
                and now - self.last_progress >= MENU_PROCEED_DELAY
            ):
                self.last_progress = now
                self.state, point, text = lobby.action(now, "Continue after no detections", MENU_PROCEED)
            self.action = (point, text)
            if touch and (point is not None or text) and not can_act():
                self.action = None
                self.state = "Menu input suspended"
                return False
            if touch and point is not None:
                touch.tap(point)
                self.match_requested = self.state in ("Start match", "Play again after win")
            if self.settings.game_mode == "auto" and self.state == "Start match" and point is not None:
                self.game_mode = game_mode_title([
                    word for word in words
                    if 0.38 <= word.point[0] <= 0.73 and 0.8 <= word.point[1] <= 1
                ]) or "auto"
            if touch and text:
                device.text(text, **command_options)
            self.lobby = lobby
            if self.state == "Play again after win" and point is not None:
                self.rematch = None
                self.rematch_started = now
            if touch and text and can_act():
                device.run("shell", "input", "keyevent", "66", **command_options)
            if touch and (point is not None or text):
                self.next_menu_capture = time.monotonic() + 0.35
        else:
            self.state = "Menu input suspended"
        if returning:
            self.state = "Returning to lobby"
        elif outcome:
            self.state = outcome
        return False
