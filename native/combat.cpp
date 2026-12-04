#include "terrain.hpp"

#include <pybind11/stl.h>

#include <map>
#include <optional>
#include <string_view>
#include <tuple>
#include <vector>

namespace {

enum class ActorKind { enemy, spawnable, box, teammate, indicator, ball, player, power_cube, other };

ActorKind kind_of(const py::handle& actor) {
    const auto label = actor.attr("label");
    const auto name = label.cast<std::string_view>();
    if (name == "enemy") return ActorKind::enemy;
    if (name == "enemy_spawnable") return ActorKind::spawnable;
    if (name == "box") return ActorKind::box;
    if (name == "teammate") return ActorKind::teammate;
    if (name == "teammate_indicator") return ActorKind::indicator;
    if (name == "ball") return ActorKind::ball;
    if (name == "player") return ActorKind::player;
    if (name == "power_cube") return ActorKind::power_cube;
    return ActorKind::other;
}

Position position_of(const py::handle& actor) {
    return actor.attr("point").cast<Position>();
}

Position relative(Position point, Position origin, double ratio) {
    return {(point.first - origin.first) * ratio, point.second - origin.second};
}

double norm(Position offset) {
    return std::hypot(offset.first, offset.second);
}

py::object best_player(const py::iterable& actors) {
    py::object player = py::none();
    double best = 0;
    for (const auto& actor : actors) {
        const auto label = actor.attr("label");
        if (label.cast<std::string_view>() != "player") continue;
        const auto score = actor.attr("score").cast<double>();
        if (player.is_none() || score > best) {
            best = score;
            player = py::reinterpret_borrow<py::object>(actor);
        }
    }
    return player;
}

std::optional<std::pair<py::dict, py::tuple>> objective_cells(
    const py::iterable& actors, std::pair<int, int> shape, Cell origin, const py::object& occupied_ball
) {
    const auto [height, width] = shape;
    if (width <= 0 || height <= 0) throw std::invalid_argument("Invalid objective grid dimensions");
    std::map<Cell, py::object> candidates;
    for (const auto& actor : actors) {
        if (actor.is(occupied_ball)) continue;
        const auto kind = kind_of(actor);
        if (kind != ActorKind::ball && kind != ActorKind::power_cube) continue;
        const auto p = world_cell(position_of(actor), width, height);
        if (p != origin) candidates.insert_or_assign(p, py::reinterpret_borrow<py::object>(actor));
    }
    if (candidates.empty()) return std::nullopt;
    py::dict cells;
    py::tuple goals(candidates.size());
    py::ssize_t i = 0;
    for (const auto& [cell, detection] : candidates) {
        const auto point = py::cast(cell);
        cells[point] = detection;
        goals[i++] = point;
    }
    return std::pair{std::move(cells), std::move(goals)};
}

py::tuple pursuit_cells(const py::iterable& actors, std::pair<int, int> shape, Cell origin, Cell destination) {
    const auto [height, width] = shape;
    if (width <= 0 || height <= 0) throw std::invalid_argument("Invalid pursuit grid dimensions");
    std::vector<Cell> goals;
    for (const auto& actor : actors) {
        const auto kind = kind_of(actor);
        if (kind != ActorKind::enemy && kind != ActorKind::spawnable) continue;
        const auto p = world_cell(position_of(actor), width, height);
        if (p != origin) goals.push_back(p);
    }
    std::sort(goals.begin(), goals.end());
    goals.erase(std::unique(goals.begin(), goals.end()), goals.end());
    if (goals.size() == 1 && goals.front() == destination) return py::tuple();
    py::tuple cells(goals.size());
    for (std::size_t i = 0; i < goals.size(); ++i) cells[i] = py::cast(goals[i]);
    return cells;
}

struct Target {
    ActorKind kind;
    double distance;
    py::ssize_t index;
    Position offset{};
    const PyObject* actor = nullptr;
};

using Indices = std::vector<py::ssize_t>;
using Targets = std::tuple<py::ssize_t, std::optional<Position>, Indices, py::ssize_t, py::ssize_t, py::ssize_t, bool>;
using Tracking = std::tuple<Position, double, double>;

std::optional<Position> intercept(Position offset, Position velocity, double speed, double reach);

std::optional<Position> aim_direction(Position offset, double distance) {
    if (!(distance > 1e-5)) return std::nullopt;
    return Position{offset.first / distance, offset.second / distance};
}

template<typename Table>
bool ball_in_reach(Position ball, Position player, double ratio, const TerrainRays& rays,
                   Cell origin, const Table& blocked) {
    return norm(relative(ball, player, ratio)) < 0.065
        && rays.clear(origin, rays.cell(ball), blocked);
}

Targets select_targets(
    const py::sequence& actors, Position player, const Terrain& terrain,
    const Blockers& shot_blockers, const Blockers& contact_blockers, double ratio,
    double reach, double danger_range, bool lob, bool holding_ball,
    const std::optional<Tracking>& tracking
) {
    const TerrainRays rays(terrain);
    const auto blocked = blocker_view(shot_blockers);
    const auto contact = blocker_view(contact_blockers);
    const auto origin = rays.cell(player);
    constexpr auto infinity = std::numeric_limits<double>::infinity();
    Target foe{ActorKind::other, infinity, -1};
    Target ally{ActorKind::other, infinity, -1};
    Target box{ActorKind::other, infinity, -1};
    std::vector<Target> visible;
    bool ball_near = false;
    const PyObject* tracked_actor = nullptr;
    double tracking_distance = infinity;
    Position tracked_motion{};
    const auto size = actors.size();
    for (py::ssize_t i = 0; i < size; ++i) {
        const py::object actor = actors[i];
        const auto kind = kind_of(actor);
        if (kind == ActorKind::ball && !ball_near) {
            ball_near = ball_in_reach(position_of(actor), player, ratio, rays, origin, contact);
        }
        if (kind > ActorKind::indicator) continue;
        const auto point = position_of(actor);
        const auto offset = relative(point, player, ratio);
        const double distance = norm(offset);
        const Target target{kind, distance, i, offset, actor.ptr()};
        if (tracking && kind == ActorKind::enemy) {
            const auto motion = relative(point, std::get<0>(*tracking), ratio);
            const double displacement = norm(motion);
            if (displacement < tracking_distance) {
                tracking_distance = displacement;
                tracked_motion = motion;
                tracked_actor = actor.ptr();
            }
        }
        if (kind == ActorKind::teammate || kind == ActorKind::indicator) {
            if (distance < ally.distance) ally = target;
            continue;
        }
        auto& nearest = kind == ActorKind::box ? box : foe;
        if (distance < nearest.distance) nearest = target;
        if ((distance <= reach || (kind != ActorKind::box && distance < danger_range))
            && (lob || rays.clear(origin, rays.cell(point), blocked))) {
            visible.push_back(target);
        }
    }

    std::sort(visible.begin(), visible.end(), [](const Target& a, const Target& b) {
        return std::tie(a.kind, a.distance, a.index) < std::tie(b.kind, b.distance, b.index);
    });
    py::ssize_t selected = -1;
    std::optional<Position> aim;
    const auto predict = [&](const Target& target, const Tracking& history) -> std::optional<Position> {
        const auto interval = std::get<1>(history);
        const Position velocity{tracked_motion.first / interval, tracked_motion.second / interval};
        const auto predicted = intercept(target.offset, velocity, std::get<2>(history), reach);
        if (!predicted) return std::nullopt;
        const Position point{player.first + predicted->first / ratio, player.second + predicted->second};
        if (!(point.first >= 0 && point.first <= 1 && point.second >= 0 && point.second <= 1)
            || (!lob && !rays.clear(origin, rays.cell(point), blocked))) return std::nullopt;
        return aim_direction(*predicted, norm(*predicted));
    };
    if (!holding_ball) {
        const PyObject* first_actor = nullptr;
        for (const auto& target : visible) {
            if (target.distance > reach || target.actor == first_actor) continue;
            const bool initial = selected < 0;
            if (initial) {
                selected = target.index;
                first_actor = target.actor;
            }
            const bool use_motion = initial && tracking && tracked_actor == target.actor
                && tracking_distance > 0 && tracking_distance <= 0.45 * std::get<1>(*tracking);
            aim = use_motion ? predict(target, *tracking) : aim_direction(target.offset, target.distance);
            if (aim) {
                selected = target.index;
                break;
            }
        }
    }
    visible.erase(std::remove_if(visible.begin(), visible.end(), [&](const Target& target) {
        return target.kind == ActorKind::box || target.distance >= danger_range;
    }), visible.end());
    std::sort(visible.begin(), visible.end(), [](const Target& a, const Target& b) {
        return std::tie(a.distance, a.kind, a.index) < std::tie(b.distance, b.kind, b.index);
    });
    Indices threats;
    threats.reserve(visible.size());
    for (const auto& target : visible) threats.push_back(target.index);
    return {selected, aim, std::move(threats), foe.index, ally.index, box.index, ball_near};
}

std::optional<Position> intercept(Position offset, Position velocity, double speed, double reach) {
    const auto [x, y] = offset;
    const double distance = norm(offset);
    if (distance == 0 || speed <= 0) return std::nullopt;
    const double scale = std::max(speed, norm(velocity));
    const double vx = velocity.first / scale, vy = velocity.second / scale;
    const double radial = (x * vx + y * vy) / distance;
    const double lateral = (x * vy - y * vx) / distance;
    const double scaled_speed = speed / scale;
    const double squared = scaled_speed * scaled_speed - lateral * lateral;
    if (squared < -1e-12) return std::nullopt;
    const double closing = std::sqrt(std::max(0.0, squared)) - radial;
    if (closing <= 0) return std::nullopt;
    const double flight = distance / closing;
    if (flight * scaled_speed > reach + 1e-9) return std::nullopt;
    return Position{x + vx * flight, y + vy * flight};
}

py::object ball_contact(
    Position ball, const py::iterable& actors, const Terrain& terrain, const Blockers& blockers,
    double ratio
) {
    const TerrainRays rays(terrain);
    const auto blocked = blocker_view(blockers);
    const auto target = rays.cell(ball);
    py::object contact = py::none();
    for (const auto& actor : actors) {
        const auto kind = kind_of(actor);
        if (kind != ActorKind::player && kind != ActorKind::teammate && kind != ActorKind::enemy) continue;
        const auto point = position_of(actor);
        if (norm(relative(ball, point, ratio)) < 0.045
            && rays.clear(rays.cell(point), target, blocked)) {
            if (!contact.is_none()) return py::none();
            contact = py::reinterpret_borrow<py::object>(actor);
        }
    }
    return contact;
}

std::optional<Position> passing_lane(
    Position player, const py::iterable& actors, const Terrain& terrain, const Blockers& blockers,
    double ratio
) {
    std::vector<Position> opponents, teammates;
    double pressure = std::numeric_limits<double>::infinity();
    for (const auto& actor : actors) {
        switch (kind_of(actor)) {
            case ActorKind::enemy: {
                const auto offset = relative(position_of(actor), player, ratio);
                pressure = std::min(pressure, norm(offset));
                opponents.push_back(offset);
                break;
            }
            case ActorKind::teammate: teammates.push_back(position_of(actor)); break;
            default: break;
        }
    }
    if (pressure >= 0.32) return std::nullopt;
    const TerrainRays rays(terrain);
    const auto blocked = blocker_view(blockers);
    const auto origin = rays.cell(player);
    const double required_clearance = std::max(0.18, pressure + 0.075);
    std::optional<Position> best;
    std::pair<double, double> best_score{};
    for (const auto& teammate : teammates) {
        const auto [dx, dy] = relative(teammate, player, ratio);
        const double distance = std::hypot(dx, dy);
        if (distance < 0.12 || distance > 0.34) continue;
        double clearance = std::numeric_limits<double>::infinity();
        for (const auto& [x, y] : opponents) clearance = std::min(clearance, std::hypot(dx - x, dy - y));
        if (clearance < required_clearance) continue;
        const double ux = dx / distance, uy = dy / distance;
        if (std::any_of(opponents.begin(), opponents.end(), [&](Position opponent) {
            const auto [x, y] = opponent;
            const double projection = x * ux + y * uy;
            return projection > 0 && projection < distance && std::abs(x * uy - y * ux) < 0.065;
        }) || !rays.clear(origin, rays.cell(teammate), blocked)) continue;
        const std::pair<double, double> score{clearance, -distance};
        if (!best || score > best_score) {
            best_score = score;
            best = Position{ux, uy};
        }
    }
    return best;
}

std::optional<Position> super_direction(
    const py::iterable& actors, Position player, const Terrain& terrain,
    const Blockers& shot_blockers, const Blockers& contact_blockers, double ratio,
    double reach, bool lob
) {
    const TerrainRays rays(terrain);
    const auto blocked = blocker_view(shot_blockers);
    const auto contact = blocker_view(contact_blockers);
    const auto origin = rays.cell(player);
    double closest = std::numeric_limits<double>::infinity();
    std::optional<Position> aim;
    for (const auto& actor : actors) {
        const auto kind = kind_of(actor);
        if (kind == ActorKind::ball
            && ball_in_reach(position_of(actor), player, ratio, rays, origin, contact)) return std::nullopt;
        if (kind != ActorKind::enemy) continue;
        const auto point = position_of(actor);
        const auto [dx, dy] = relative(point, player, ratio);
        const double distance = std::hypot(dx, dy);
        if (distance <= 1e-5 || distance > reach || distance >= closest) continue;
        if (lob || rays.clear(origin, rays.cell(point), blocked)) {
            closest = distance;
            aim = Position{dx / distance, dy / distance};
        }
    }
    return aim;
}

}

void bind_combat(py::module_& module) {
    module.def("best_player", &best_player);
    module.def("objective_cells", &objective_cells);
    module.def("pursuit_cells", &pursuit_cells);
    module.def("select_targets", &select_targets);
    module.def("intercept", &intercept);
    module.def("ball_contact", &ball_contact);
    module.def("passing_lane", &passing_lane);
    module.def("super_direction", &super_direction);
}
