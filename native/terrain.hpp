#pragma once

#include <pybind11/numpy.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <stdexcept>
#include <utility>

namespace py = pybind11;

using Cell = std::pair<int, int>;
using Position = std::pair<double, double>;
using Terrain = py::array_t<std::uint8_t>;
using Blockers = py::array_t<bool>;
using Grid = py::array_t<float, py::array::c_style | py::array::forcecast>;

inline auto blocker_view(const Blockers& blockers) {
    const auto table = blockers.unchecked<1>();
    if (table.shape(0) != 256) throw std::invalid_argument("Invalid terrain blocker table");
    return table;
}

inline Cell world_cell(Position point, py::ssize_t width, py::ssize_t height) {
    if (!std::isfinite(point.first) || !std::isfinite(point.second)) {
        throw std::invalid_argument("Invalid terrain position");
    }
    return {static_cast<int>(std::clamp(point.first * width, 0.0, double(width - 1))),
            static_cast<int>(std::clamp(point.second * height, 0.0, double(height - 1)))};
}

class TerrainRays {
public:
    explicit TerrainRays(const Terrain& terrain)
        : cells(terrain.unchecked<2>()) {
        if (cells.shape(0) <= 0 || cells.shape(1) <= 0
            || cells.shape(0) > std::numeric_limits<int>::max()
            || cells.shape(1) > std::numeric_limits<int>::max()) {
            throw std::invalid_argument("Invalid terrain dimensions");
        }
    }

    Cell cell(Position point) const {
        return world_cell(point, cells.shape(1), cells.shape(0));
    }

    template<typename Table>
    bool clear(Cell start, Cell end, const Table& blocked) const {
        if (!inside(start) || !inside(end)) throw std::invalid_argument("Invalid terrain ray");
        const int dx = std::abs(end.first - start.first), dy = std::abs(end.second - start.second);
        const int sx = (end.first > start.first) - (end.first < start.first);
        const int sy = (end.second > start.second) - (end.second < start.second);
        const std::int64_t twice_dx = 2LL * dx, twice_dy = 2LL * dy;
        std::int64_t crossing = dy - dx;
        auto [x, y] = start;
        while (x != end.first || y != end.second) {
            if (crossing == 0) {
                if (blocked(cells(y, x + sx)) || blocked(cells(y + sy, x))) return false;
                x += sx;
                y += sy;
                crossing += twice_dy - twice_dx;
            } else if (crossing < 0) {
                x += sx;
                crossing += twice_dy;
            } else {
                y += sy;
                crossing -= twice_dx;
            }
            if (blocked(cells(y, x))) return false;
        }
        return true;
    }

private:
    bool inside(Cell point) const {
        const auto [x, y] = point;
        return x >= 0 && y >= 0 && x < cells.shape(1) && y < cells.shape(0);
    }

    decltype(std::declval<const Terrain&>().unchecked<2>()) cells;
};

void bind_combat(py::module_& module);
void bind_grid(py::module_& module);
