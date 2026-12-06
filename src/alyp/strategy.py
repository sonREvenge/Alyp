from dataclasses import dataclass
from math import hypot

import cv2
import numpy as np

from . import _navigation
from ._navigation import escape_goals, escape_path, line_clear, route_to_any
from ._navigation import intercept as intercept
from ._vision_native import ball_possession_glow, gas_direction
from .settings import CUSTOM_PRIORITIES

MOVEMENT_BLOCKERS = np.zeros(256, np.float32)
MOVEMENT_BLOCKERS[[1, 3, 4, 5, 6, 13]] = 1
CONTACT_BLOCKERS = MOVEMENT_BLOCKERS.astype(bool)
MOVEMENT_COST = np.ones(256, np.float32)
MOVEMENT_COST[[11, 12, 255]] = [2, 8, 3]
SHOT_BLOCKERS = np.zeros(256, bool)
SHOT_BLOCKERS[[1, 5, 6, 13]] = True


@dataclass(slots=True)
class Decision:
    reason: str
    direction: tuple | None = None
    aim: tuple | None = None
    ability: str | None = None
    path: tuple = ()
    target_label: str | None = None
    holding_ball: bool = False
    script_actions: tuple | None = None


def unit(x, y):
    length = hypot(x, y)
    return (x / length, y / length) if length > 1e-5 else None


def navigation_grid(terrain, ratio):
    size = (max(12, round(40 * ratio)), 40)
    if terrain.shape[0] >= size[1] and terrain.shape[1] >= size[0]:
        return _navigation.reduce_navigation_grid(terrain, size[1], size[0], MOVEMENT_BLOCKERS, MOVEMENT_COST)
    weights = cv2.LUT(terrain, MOVEMENT_BLOCKERS)
    coverage = cv2.resize(weights, size, interpolation=cv2.INTER_AREA)
    cv2.LUT(terrain, MOVEMENT_COST, dst=weights)
    costs = cv2.resize(weights, size, interpolation=cv2.INTER_AREA)
    _navigation.finish_navigation_grid(coverage, costs)
    return costs


def cell(point, grid):
    h, w = grid.shape
    return min(w - 1, max(0, int(point[0] * w))), min(h - 1, max(0, int(point[1] * h)))


def visible(start, end, terrain):
    return line_clear(terrain, cell(start, terrain), cell(end, terrain), SHOT_BLOCKERS)


def nearby_gas(frame, player, radius_in_pixels=212):
    height, width = frame.shape[:2]
    scale = min(width / 1920, height / 1080)
    x1, _, x2, y2 = player.box
    px = round((x1 + x2) * width / 2)
    py = max(0, round(y2 * height - 53 * scale))
    radius = max(1, round(radius_in_pixels * scale))
    left, top = max(0, px - radius), max(0, py - radius)
    region = frame[top : py + radius, left : px + radius]
    direction = gas_direction(region, px - left, py - top, 7000 / (2 * 212**2))
    if direction is None:
        return None
    dx, dy = direction
    length = hypot(dx, dy)
    return player.point[0] + radius * dx / (length * width), player.point[1] + radius * dy / (length * height)


class Strategy:
    def __init__(self):
        self.target = None
        self.pyla = self.pyla_key = None
        self.last_move = None
        self.last_position = None
        self.still_since = 0
        self.last_terrain = None
        self.mask = self.grid = None
        self.grid_ratio = None
        self.objective_key = self.objective_grid = self.objective_path = None
        self.support_geometry = None
        self.support_goals = ()
        self.support_key = self.support_path = None
        self.route_key = self.route_path = None
        self.report_path = self.report_shape = self.report = None
        self.escape_geometry = None
        self.escape_candidates = ()
        self.escape_key = self.escape_path = None
        self.possession_at = None

    def movement(self, direction, now):
        if not direction or self.last_move is None or now - self.last_move > 0.75:
            self.last_terrain = None
        self.last_move = now if direction else None

    def choose_objective(self, objects, costs, origin, *, occupied_ball=None):
        prepared = _navigation.objective_cells(objects, costs.shape, origin, occupied_ball)
        if prepared is None:
            return None, None
        candidates, goals = prepared
        key = origin, goals
        if key != self.objective_key or (
            costs is not self.objective_grid and _navigation.grids_differ(costs, self.objective_grid)
        ):
            self.objective_path = route_to_any(costs, origin, key[1])
            self.objective_key = key
        self.objective_grid = costs
        path = self.objective_path
        return (candidates[path[-1]], path) if path else (None, None)

    def support_route(self, player, teammates, terrain, costs, origin, ratio):
        geometry = player.point, tuple(sorted(o.point for o in teammates))
        if geometry != self.support_geometry:
            goals = {
                position
                for point in geometry[1]
                for position in _navigation.ball_support_cells(
                    player.point, point, terrain, SHOT_BLOCKERS, costs, ratio
                )
            }
            self.support_goals = tuple(sorted(goals))
            self.support_geometry = geometry
        key = origin, self.support_goals
        if key != self.support_key:
            self.support_path = route_to_any(costs, origin, self.support_goals) if self.support_goals else []
            self.support_key = key
        return self.support_path

    def movement_route(self, origin, destination, alternatives, opposite=None):
        key = origin, destination, alternatives, opposite
        if self.route_key != key:
            self.route_path = _navigation.movement_path(self.grid, origin, destination, alternatives, opposite)
            self.route_key = key
        return self.route_path

    def escape_route(self, origin, player, danger, ratio, others, *, gas):
        costs = self.grid
        heading = unit((player[0] - danger[0]) * ratio, player[1] - danger[1])
        geometry = origin, costs.shape, heading
        if geometry != self.escape_geometry:
            self.escape_candidates = tuple(escape_goals(*geometry))
            self.escape_geometry = geometry
        enemy = cell(danger, costs)
        key = origin, enemy, self.escape_candidates, others, gas
        if key != self.escape_key:
            self.escape_path = escape_path(costs, origin, enemy, self.escape_candidates, others)
            if gas and others and len(self.escape_path) == 1:
                self.escape_path = escape_path(costs, origin, enemy, self.escape_candidates)
            self.escape_key = key
        return self.escape_path

    def decide(
        self,
        objects,
        terrain,
        ratio,
        now,
        style="balanced",
        reach=0.43,
        projectile_speed=0.0,
        lob=False,
        retreat_range=0,
        *,
        captured_at=None,
        showdown_frame=None,
        brawl_ball_frame=None,
        custom_priorities=CUSTOM_PRIORITIES,
        pyla=None,
    ):
        key = (style, pyla[1].brawler, pyla[0]) if pyla else None
        if key != self.pyla_key:
            if self.pyla is not None:
                self.pyla.close()
            self.pyla = None
            self.pyla_key = key
        player = _navigation.best_player(objects)
        if player is None:
            self.movement(None, now)
            self.target = None
            self.possession_at = None
            return Decision("Player not detected")
        if brawl_ball_frame is not None:
            objects = [obj for obj in objects if obj.label not in ("power_cube", "box")]
        elif showdown_frame is not None:
            objects = [obj for obj in objects if obj.label != "ball"]
        px, py = player.point
        target_time = now if captured_at is None else captured_at
        glow = brawl_ball_frame is not None and ball_possession_glow(brawl_ball_frame)
        holding_ball = glow or (
            brawl_ball_frame is not None and self.possession_at is not None
            and 0 <= target_time - self.possession_at < 0.24
            and not any(
                o.label == "ball" and hypot((o.point[0] - px) * ratio, o.point[1] - py) > 0.11
                for o in objects
            )
        )
        if glow:
            self.possession_at = target_time
            aim = _navigation.passing_lane(player.point, objects, terrain, CONTACT_BLOCKERS, ratio)
            if aim is not None:
                self.target = None
                return Decision("Passing to an ally", aim=aim, ability="pass", target_label="teammate", holding_ball=True)
        elif not holding_ball:
            self.possession_at = None
        if terrain is not self.mask or ratio != self.grid_ratio or terrain.flags.writeable:
            grid = navigation_grid(terrain, ratio)
            if self.grid is None or _navigation.grids_differ(grid, self.grid):
                self.grid = grid
                self.route_key = self.route_path = None
                self.escape_key = self.escape_path = None
                self.support_key = self.support_path = None
            self.mask, self.grid_ratio = terrain, ratio
            self.support_geometry = None
        costs = self.grid

        def distance(obj):
            return hypot((obj.point[0] - px) * ratio, obj.point[1] - py)

        danger_range = retreat_range or reach * (0.7 if style == "survive" else 0.45)
        tracking = None
        if projectile_speed and self.target and not holding_ball:
            previous, previous_time = self.target
            interval = target_time - previous_time
            if previous.label == "enemy" and 0.01 <= interval <= 0.25:
                tracking = previous.point, interval, projectile_speed
        target_index, aim, threats, foe_index, ally_index, box_index, ball_near = _navigation.select_targets(
            objects, player.point, terrain, SHOT_BLOCKERS, CONTACT_BLOCKERS,
            ratio, reach, danger_range, lob, holding_ball, tracking,
        )
        target = objects[target_index] if target_index >= 0 else None
        ally = objects[ally_index] if ally_index >= 0 else None
        box = objects[box_index] if box_index >= 0 else None
        self.target = (target, target_time) if target else None
        ability = "attack" if aim else None
        opponent = target if aim and target.label != "box" else None
        foe = opponent or (objects[foe_index] if foe_index >= 0 else None)
        retreat = bool(threats)
        origin = cell(player.point, costs)
        objective = objective_path = None
        contact = None
        support_path = []
        gas = nearby_gas(showdown_frame, player) if showdown_frame is not None else None
        if pyla and not holding_ball:
            from .pyla_style import PylaStyle

            source, entry, frame, controls = pyla
            if self.pyla is None:
                self.pyla = PylaStyle(source)
            move, actions = self.pyla.run(objects, player, terrain, ratio, entry, frame, controls, showdown_frame, now)
            direction = unit(*move)
            if gas is None:
                return Decision(style[5:], direction, aim, "attack" if "attack" in actions else None,
                                target_label=target.label if target else None, script_actions=actions)
        if not (holding_ball or retreat) and gas is None:
            balls = [obj for obj in objects if obj.label == "ball"]
            if len(balls) == 1:
                contact = _navigation.ball_contact(balls[0].point, objects, terrain, CONTACT_BLOCKERS, ratio)
            objective, objective_path = self.choose_objective(
                objects, costs, origin, occupied_ball=balls[0] if contact is not None else None
            )
            if objective is None and contact is not None:
                teammates = []
                if contact is player:
                    teammates = [o for o in objects if o.label == "teammate"]
                elif contact.label == "teammate":
                    teammates = [contact]
                if teammates and all(distance(o) > 0.22 for o in teammates):
                    support_path = self.support_route(player, teammates, terrain, costs, origin, ratio)

        def approach():
            if opponent and distance(opponent) < reach * 0.9:
                side = 1 if int(now / 1.4) % 2 else -1
                return (px - aim[1] * side * 0.16 / ratio, py + aim[0] * side * 0.16), "Moving and firing"
            return foe.point, "Closing distance"

        explore = (0.35 if int(now / 5) % 2 else 0.65, 0.24)
        if showdown_frame is not None and hypot((px - 0.5) * ratio, py - 0.5) > 0.10:
            explore = (0.5, 0.5)
        if retreat:
            danger = objects[threats[0]].point
            if holding_ball:
                sidestep = 0.24 / ratio if px >= danger[0] else -0.24 / ratio
                dest, reason = (px + sidestep, py), "Protecting the ball"
            else:
                dest, reason = (2 * px - danger[0], 2 * py - danger[1]), "Backing away"
        elif holding_ball:
            dest, reason = (0.5, 0.18), "Carrying the ball"
        elif style == "custom":
            dest, reason = player.point, "Holding position"
            for priority in custom_priorities:
                if priority == "hold":
                    break
                if priority == "explore":
                    dest, reason = explore, "Exploring"
                    break
                if priority == "opponents" and foe:
                    dest, reason = approach()
                    break
                if priority == "allies" and ally and distance(ally) > 0.18:
                    dest, reason = ally.point, "Moving toward an ally"
                    break
                if priority == "objectives":
                    if objective:
                        dest, reason = objective.point, objective.label
                        break
                    if support_path:
                        dest, reason = None, "Supporting ally near the ball"
                        break
                    if box:
                        dest, reason = box.point, "Moving toward a box"
                        break
        elif objective:
            dest, reason = objective.point, objective.label
        elif support_path:
            dest = None
            reason = (
                "Moving alongside teammate"
                if contact is player
                else "Supporting ally near the ball"
            )
        elif style == "support" and ally and distance(ally) > 0.22:
            dest, reason = ally.point, "Moving toward an ally"
        elif foe and style != "survive":
            dest, reason = approach()
        elif box:
            dest, reason = box.point, "Moving toward a box"
        elif ally and distance(ally) > 0.18:
            dest, reason = ally.point, "Moving toward an ally"
        else:
            dest, reason = explore, "Exploring"
        if ball_near:
            aim = ability = None
        if self.last_move is None or now - self.last_move > 0.75:
            self.last_terrain = None
        if self.last_move is not None and (
            self.last_terrain is None
            or (self.last_terrain is not costs and _navigation.grids_differ(self.last_terrain, costs, 0.12))
            or (
                self.last_position
                and hypot(px - self.last_position[0], py - self.last_position[1]) > 0.04
            )
        ):
            self.still_since, self.last_position, self.last_terrain = now, (px, py), costs
        elif not retreat and self.last_terrain is not None and now - self.still_since > 2.4:
            dest = (0.85 if int(now / 3) % 2 else 0.15, min(py, 0.45) if holding_ball else 0.72)
            reason = "Getting unstuck"
            if now - self.still_since > 3.3:
                self.still_since = now
        if gas is not None:
            path = ()
        elif retreat and not holding_ball:
            others = tuple(cell(objects[index].point, costs) for index in threats[1:])
            path = self.escape_route(origin, player.point, danger, ratio, others, gas=False)
        elif objective and dest == objective.point:
            path = objective_path
        elif dest is None:
            path = support_path
        else:
            destination = cell(dest, costs)
            alternatives = ()
            if reason == "Closing distance" and not aim:
                alternatives = _navigation.pursuit_cells(objects, costs.shape, origin, destination)
            opposite = None
            if reason == "Moving and firing":
                other_side = cell((2 * px - dest[0], 2 * py - dest[1]), costs)
                if other_side != origin and costs[other_side[1], other_side[0]] == 1:
                    opposite = other_side
            path = self.movement_route(origin, destination, alternatives, opposite)
        if showdown_frame is not None and (gas is not None or len(path) >= 2):
            cloud = nearby_gas(showdown_frame[::2, ::2], player, 424)
            if cloud is not None and gas is not None:
                dx = gas[0] - px + 0.5 * (cloud[0] - px)
                dy = gas[1] - py + 0.5 * (cloud[1] - py)
                distance_to_gas = hypot((gas[0] - px) * ratio, gas[1] - py)
                length = hypot(dx * ratio, dy)
                if length > distance_to_gas / 2:
                    gas = px + dx * distance_to_gas / length, py + dy * distance_to_gas / length
            elif cloud is not None:
                dx, dy = (cloud[0] - px) * ratio, cloud[1] - py
                sx, sy = path[1][0] - origin[0], path[1][1] - origin[1]
                if dx * sx + dy * sy > 0.5 * hypot(dx, dy) * hypot(sx, sy):
                    gas = cloud
        if gas is not None:
            others = tuple(cell(objects[index].point, costs) for index in threats)
            path = self.escape_route(origin, player.point, gas, ratio, others, gas=True)
            reason = "Avoiding Showdown gas"
        shape = costs.shape
        if path is not self.report_path or shape != self.report_shape:
            self.report = _navigation.movement_report(path, shape)
            self.report_path, self.report_shape = path, shape
        direction, positions = self.report
        return Decision(
            reason, direction, aim, ability, positions,
            target.label if aim is not None else None,
            holding_ball,
            actions if pyla and not holding_ball else None,
        )
