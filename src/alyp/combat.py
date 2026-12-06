from ._navigation import best_player, super_direction
from ._vision_native import charged
from .settings import SHOWDOWN_MODES
from .strategy import CONTACT_BLOCKERS, SHOT_BLOCKERS


class CombatControls:
    def __init__(self, points):
        self.points = points
        self.last_action = float("-inf")
        self.cooldowns = {}
        self.held_since = None
        self.last_hold = None
        self.direction = None

    def reset(self, touch):
        self.held_since = None
        self.last_hold = None
        self.direction = None
        touch.reset()

    def apply(
        self,
        touch,
        decision,
        frame,
        now,
        allowed=(),
        fresh=lambda: True,
        super_aim=None,
        hold_seconds=0,
    ):
        if not fresh():
            self.reset(touch)
            return "Input suspended"
        touch.move(decision.direction, self.points["move"])
        self.direction = decision.direction
        if not fresh():
            self.reset(touch)
            return "Input suspended"
        if decision.script_actions is not None:
            return self._script_actions(touch, decision, now, allowed, super_aim, fresh)
        if self.held_since is not None:
            if (
                decision.ability != "attack"
                or decision.aim is None
                or now - self.last_hold > 0.8
            ):
                self.reset(touch)
                return "Charge cancelled"
            sent = touch.hold(self.points["attack"], decision.aim)
            if not fresh():
                self.reset(touch)
                return "Input suspended"
            if sent is not False:
                self.last_hold = now
            if now - self.held_since < hold_seconds:
                return "Charging attack"
            touch.release_attack()
            self.held_since = None
            self.last_hold = None
            self.last_action = now
            if not fresh():
                self.reset(touch)
                return "Input suspended"
            return "attack"
        if now - self.last_action <= 0.28:
            return "Moving" if decision.direction else "Waiting"
        ability = decision.ability
        for name, hues in (
            ("hypercharge", (130, 168)),
            ("super", (17, 35)),
            ("gadget", (39, 90)),
        ):
            if decision.holding_ball or name not in allowed or now < self.cooldowns.get(name, 0):
                continue
            if name == "super":
                if callable(super_aim):
                    super_aim = super_aim()
                if super_aim is None:
                    continue
            elif decision.ability is None or decision.target_label in ("box", "enemy_spawnable"):
                continue
            if charged(frame, self.points[name], hues):
                ability = name
                break
        if not fresh():
            self.reset(touch)
            return "Input suspended"
        if ability is None:
            return "Moving" if decision.direction else "Waiting"
        if ability == "attack" and hold_seconds:
            if not touch.supports_hold:
                raise ValueError(
                    "Charged attacks require multitouch input. Use automatic or bridge input."
                )
            touch.hold(self.points["attack"], decision.aim)
            if not fresh():
                self.reset(touch)
                return "Input suspended"
            self.held_since = now
            self.last_hold = now
            return "Charging attack"
        aim = (
            super_aim
            if ability == "super"
            else decision.aim
            if ability in ("attack", "pass")
            else None
        )
        touch.tap(self.points["attack" if ability == "pass" else ability], aim)
        if ability not in ("attack", "pass"):
            self.cooldowns[ability] = now + 2
        self.last_action = now
        if not fresh():
            self.reset(touch)
            return "Input suspended"
        return ability

    def _script_actions(self, touch, decision, now, allowed, super_aim, fresh):
        result = "Moving" if decision.direction else "Waiting"
        for action in decision.script_actions:
            if not fresh():
                self.reset(touch)
                return "Input suspended"
            if action == "release":
                if self.held_since is not None:
                    touch.release_attack()
                    self.held_since = None
                    self.last_hold = None
                    result = "attack"
            elif action == "hold":
                if not touch.supports_hold:
                    raise ValueError("This playstyle needs multitouch for charged attacks.")
                if touch.hold(self.points["attack"], decision.aim or decision.direction or (0, -1)) is not False:
                    self.held_since = self.held_since if self.held_since is not None else now
                    self.last_hold = now
                    result = "Charging attack"
            else:
                if action != "attack" and (action not in allowed or decision.target_label == "enemy_spawnable"):
                    continue
                if now < self.cooldowns.get(action, 0):
                    continue
                aim = decision.aim if action == "attack" else None
                if action == "super" and callable(super_aim):
                    aim = super_aim()
                touch.tap(self.points[action], aim)
                self.cooldowns[action] = now + (0.28 if action == "attack" else 0.8)
                result = action
        if not fresh():
            self.reset(touch)
            return "Input suspended"
        return result


def super_target(objects, terrain, ratio, entry, game_mode="auto"):
    player = best_player(objects)
    if player is None or terrain is None:
        return None
    if game_mode in SHOWDOWN_MODES:
        objects = (obj for obj in objects if obj.label == "enemy")
    return super_direction(
        objects, player.point, terrain, SHOT_BLOCKERS, CONTACT_BLOCKERS, ratio, entry.super_reach, entry.super_lob
    )
