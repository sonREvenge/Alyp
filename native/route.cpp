#include "terrain.hpp"

#include <pybind11/stl.h>
#include <algorithm>
#include <array>
#include <cstdint>
#include <cmath>
#include <functional>
#include <limits>
#include <optional>
#include <utility>
#include <vector>

using Point = Cell;

std::vector<Point> search(const Grid& grid, Point start, const std::vector<Point>& goals, bool partial) {
    const auto shape = grid.unchecked<2>();
    const auto count = static_cast<size_t>(grid.size());
    if (count > std::numeric_limits<int>::max())
        throw std::invalid_argument("Terrain grid is too large");
    const int width = static_cast<int>(shape.shape(1));
    const int height = static_cast<int>(shape.shape(0));
    const float* costs = grid.data();
    const auto inside = [&](int x, int y) {
        return x >= 0 && x < width && y >= 0 && y < height;
    };
    if (!inside(start.first, start.second))
        throw std::invalid_argument("Point outside the terrain grid");
    std::vector<bool> targets(goals.size() > 1 ? count : 0);
    int single_target = -1;
    int left = width, right = -1, top = height, bottom = -1;
    for (auto [x, y] : goals) {
        if (!inside(x, y)) throw std::invalid_argument("Point outside the terrain grid");
        const int target = y * width + x;
        if (!partial && !(costs[target] >= 1) && Point{x, y} != start) continue;
        single_target = target;
        if (!targets.empty()) targets[single_target] = true;
        left = std::min(left, x);
        right = std::max(right, x);
        top = std::min(top, y);
        bottom = std::max(bottom, y);
    }
    if (right < left) return {};
    const auto distance = [&](int x, int y) {
        const int dx = std::max(0, std::max(left - x, x - right));
        const int dy = std::max(0, std::max(top - y, y - bottom));
        return std::max(dx, dy) + .41421356f * std::min(dx, dy);
    };
    const auto reached = [&](int index) {
        return targets.empty() ? index == single_target : bool(targets[index]);
    };
    const int origin = start.second * width + start.first;
    if (reached(origin)) return {start};
    int closest = origin;
    int64_t remaining = std::numeric_limits<int64_t>::max();
    using Entry = std::pair<float, int>;
    struct SearchBuffers {
        std::vector<float> score;
        std::vector<int> parent;
        std::vector<Entry> open;
    };
    static thread_local SearchBuffers scratch;
    SearchBuffers temporary;
    constexpr size_t max_reusable_cells = 16384;
    auto& [score, parent, open] = count <= max_reusable_cells ? scratch : temporary;
    score.assign(count, std::numeric_limits<float>::infinity());
    parent.resize(count);
    parent[origin] = -1;
    open.clear();
    score[origin] = 0;
    open.emplace_back(distance(start.first, start.second), origin);
    const std::greater<Entry> order;
    while (!open.empty()) {
        std::pop_heap(open.begin(), open.end(), order);
        const auto [estimate, index] = open.back();
        open.pop_back();
        const int x = index % width, y = index / width;
        const float current_score = score[index];
        if (estimate > current_score + distance(x, y)) continue;
        if (reached(index)) {
            closest = index;
            break;
        }
        if (partial) {
            const int64_t dx = x - left, dy = y - top;
            const int64_t squared = dx * dx + dy * dy;
            if (squared < remaining) {
                remaining = squared;
                closest = index;
            }
        }
        const auto advance = [&](int neighbor, int dx, int dy, float weight, float movement_cost) {
            const float next = current_score + weight * movement_cost;
            if (next >= score[neighbor]) return;
            parent[neighbor] = index;
            score[neighbor] = next;
            open.emplace_back(next + distance(x + dx, y + dy), neighbor);
            std::push_heap(open.begin(), open.end(), order);
        };
        constexpr float diagonal = 1.41421356f;
        const float west = x > 0 ? costs[index - 1] : 0;
        const float east = x + 1 < width ? costs[index + 1] : 0;
        if (y > 0 && costs[index - width] >= 1) {
            const int north = index - width;
            if (west >= 1 && costs[north - 1] >= 1) advance(north - 1, -1, -1, costs[north - 1], diagonal);
            advance(north, 0, -1, costs[north], 1);
            if (east >= 1 && costs[north + 1] >= 1) advance(north + 1, 1, -1, costs[north + 1], diagonal);
        }
        if (west >= 1) advance(index - 1, -1, 0, west, 1);
        if (east >= 1) advance(index + 1, 1, 0, east, 1);
        if (y + 1 < height && costs[index + width] >= 1) {
            const int south = index + width;
            if (west >= 1 && costs[south - 1] >= 1) advance(south - 1, -1, 1, costs[south - 1], diagonal);
            advance(south, 0, 1, costs[south], 1);
            if (east >= 1 && costs[south + 1] >= 1) advance(south + 1, 1, 1, costs[south + 1], diagonal);
        }
    }
    if (!partial && !reached(closest)) return {};
    std::vector<Point> path;
    for (int i = closest; i != -1; i = parent[i]) path.emplace_back(i % width, i / width);
    std::reverse(path.begin(), path.end());
    return path;
}

std::vector<Point> escape_path(
    const Grid& grid,
    Point origin,
    Point enemy,
    const py::iterable& goals,
    const std::vector<Point>& others
) {
    const auto costs = grid.unchecked<2>();
    const auto clearance = [&](Point cell) {
        const auto squared_distance = [&](Point threat) {
            const double dx = double(cell.first) - threat.first;
            const double dy = double(cell.second) - threat.second;
            return dx * dx + dy * dy;
        };
        double nearest = squared_distance(enemy);
        for (const auto threat : others) {
            nearest = std::min(nearest, squared_distance(threat));
        }
        return std::sqrt(nearest);
    };
    const double initial = clearance(origin);
    std::vector<Point> best{origin};
    float best_score = 0;
    std::vector<Point> target(1);
    for (const auto& entry : goals) {
        const auto [goal, straight] = entry.cast<std::pair<Point, bool>>();
        target.front() = goal;
        auto candidate = search(grid, origin, target, true);
        const auto horizon = std::min<std::size_t>(5, candidate.size());
        double final_gain = 0;
        double minimum_gain = 0;
        float penalty = 0;
        for (std::size_t i = 1; i < horizon; ++i) {
            const auto [x, y] = candidate[i];
            final_gain = clearance(candidate[i]) - initial;
            minimum_gain = std::min(minimum_gain, final_gain);
            penalty += costs(y, x) - 1.0f;
        }
        const float score = static_cast<float>(final_gain + 2 * minimum_gain) - 0.2f * penalty;
        if (score > best_score) {
            best_score = score;
            best = std::move(candidate);
        }
        if (straight && score >= 3) break;
    }
    return best;
}

bool line_clear(const Terrain& terrain, Point start, Point end, const Blockers& blockers) {
    return TerrainRays(terrain).clear(start, end, blocker_view(blockers));
}

std::vector<Point> movement_path(
    const Grid& grid, Point start, Point destination, const std::vector<Point>& alternatives,
    const std::optional<Point>& opposite
) {
    auto path = alternatives.empty() ? std::vector<Point>{} : search(grid, start, alternatives, false);
    if (path.empty()) path = search(grid, start, {destination}, true);
    if (!opposite) return path;
    const auto costs = grid.unchecked<2>();
    const auto hazardous = [&](Point p) { return costs(p.second, p.first) > 1; };
    if (path.size() > 1 && path.back() == destination
        && std::none_of(path.begin() + 1, path.end(), hazardous)) return path;
    auto alternate = search(grid, start, {*opposite}, false);
    const auto safe = [&](Point p) { return costs(p.second, p.first) <= 1; };
    if (!alternate.empty() && std::all_of(alternate.begin() + 1, alternate.end(), safe)) return alternate;
    return path;
}

std::pair<std::optional<Position>, py::tuple> movement_report(
    const std::vector<Point>& path, std::pair<int, int> shape
) {
    const auto [height, width] = shape;
    if (width <= 0 || height <= 0) throw std::invalid_argument("Invalid navigation grid dimensions");
    py::tuple points(path.size());
    for (std::size_t i = 0; i < path.size(); ++i) {
        const auto [x, y] = path[i];
        points[i] = py::make_tuple((x + 0.5) / width, (y + 0.5) / height);
    }
    if (path.size() < 2) return {std::nullopt, std::move(points)};
    const double dx = double(path[1].first) - path[0].first;
    const double dy = double(path[1].second) - path[0].second;
    const double length = std::hypot(dx, dy);
    if (length == 0) return {std::nullopt, std::move(points)};
    return {Position{dx / length, dy / length}, std::move(points)};
}

constexpr std::array<Position, 8> movement_angles{{
    {1, 0}, {0.707, 0.707}, {0.707, -0.707}, {0, 1}, {0, -1},
    {-1, 0}, {-0.707, 0.707}, {-0.707, -0.707}
}};

std::vector<std::pair<Point, bool>> escape_goals(
    Point origin, std::pair<int, int> shape, const std::optional<Position>& heading
) {
    const auto [height, width] = shape;
    if (height <= 0 || width <= 0) throw std::invalid_argument("Invalid navigation grid dimensions");
    const auto [x, y] = origin;
    const auto [dx, dy] = heading.value_or(Position{0, 1});
    const double radius = height * 0.22;
    const std::size_t count = heading ? 5 : movement_angles.size();
    std::vector<std::pair<Point, bool>> goals;
    for (std::size_t i = 0; i < count; ++i) {
        const auto [cosine, sine] = movement_angles[i];
        const auto gx = std::nearbyint(x + radius * (dx * cosine - dy * sine));
        const auto gy = std::nearbyint(y + radius * (dy * cosine + dx * sine));
        if (!std::isfinite(gx) || !std::isfinite(gy)) throw std::invalid_argument("Invalid escape heading");
        const Point goal{static_cast<int>(std::clamp(gx, 0.0, double(width - 1))),
                         static_cast<int>(std::clamp(gy, 0.0, double(height - 1)))};
        if (goal != origin && std::none_of(goals.begin(), goals.end(), [&](const auto& candidate) {
            return candidate.first == goal;
        })) goals.emplace_back(goal, i == 0);
    }
    return goals;
}

std::vector<Point> ball_support_cells(
    Position player, Position teammate, const Terrain& terrain, const Blockers& blockers,
    const Grid& costs, double ratio
) {
    const auto [sx, sy] = teammate;
    const double dx = (player.first - sx) * ratio, dy = player.second - sy;
    const double length = std::hypot(dx, dy);
    if (length <= 1e-5) return {};
    const double ux = dx / length, uy = dy / length;
    const TerrainRays rays(terrain);
    const auto blocked = blocker_view(blockers);
    const auto destination = rays.cell(teammate);
    const auto grid = costs.unchecked<2>();
    const auto height = grid.shape(0), width = grid.shape(1);
    if (height <= 0 || width <= 0 || height > std::numeric_limits<int>::max()
        || width > std::numeric_limits<int>::max()) {
        throw std::invalid_argument("Invalid navigation grid dimensions");
    }
    std::vector<Point> goals;
    for (std::size_t i = 0; i < 5; ++i) {
        const auto [cosine, sine] = movement_angles[i];
        const double x = sx + 0.16 * (ux * cosine - uy * sine) / ratio;
        const double y = sy + 0.16 * (uy * cosine + ux * sine);
        if (!(x > 0 && x < 1 && y > 0 && y < 1)) continue;
        const int cx = std::min(static_cast<int>(width - 1), static_cast<int>(x * width));
        const int cy = std::min(static_cast<int>(height - 1), static_cast<int>(y * height));
        const Position center{(cx + 0.5) / width, (cy + 0.5) / height};
        if (grid(cy, cx) > 0 && rays.clear(rays.cell(center), destination, blocked)) {
            goals.emplace_back(cx, cy);
        }
    }
    return goals;
}

PYBIND11_MODULE(_navigation, module) {
    module.def("line_clear", &line_clear);
    module.def("movement_path", &movement_path);
    module.def("movement_report", &movement_report);
    module.def("escape_goals", &escape_goals);
    module.def("ball_support_cells", &ball_support_cells);
    bind_combat(module);
    bind_grid(module);
    module.def("escape_path", &escape_path, py::arg("costs"), py::arg("origin"),
               py::arg("enemy"), py::arg("goals"), py::arg("others") = std::vector<Point>{});
    module.def("route", [](const Grid& grid, Point start, Point goal) {
        return search(grid, start, {goal}, true);
    });
    module.def("route_to_any", [](const Grid& grid, Point start, const std::vector<Point>& goals) {
        return search(grid, start, goals, false);
    });
}
