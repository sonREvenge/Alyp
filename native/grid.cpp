#include "terrain.hpp"

#include <array>
#include <vector>

namespace {

void apply_footprint(const float* walls, float* costs, py::ssize_t height, py::ssize_t width) {
    constexpr float threshold = 0.25f;
    for (py::ssize_t y = 0; y < height; ++y) {
        for (py::ssize_t x = 0; x < width; ++x) {
            const auto i = y * width + x;
            const bool blocked = walls[i] > threshold
                || (y > 0 && walls[i - width] > threshold)
                || (y + 1 < height && walls[i + width] > threshold)
                || (x > 0 && walls[i - 1] > threshold)
                || (x + 1 < width && walls[i + 1] > threshold);
            costs[i] = blocked ? 0.0f : std::max(costs[i], 1.0f);
        }
    }
}

void finish_navigation_grid(const Grid& coverage, Grid& costs) {
    const auto walls = coverage.unchecked<2>();
    const auto grid = costs.unchecked<2>();
    const auto height = walls.shape(0), width = walls.shape(1);
    if (grid.shape(0) != height || grid.shape(1) != width) {
        throw std::invalid_argument("Navigation grids must have the same dimensions");
    }
    apply_footprint(coverage.data(), costs.mutable_data(), height, width);
}

struct Tile {
    float wall{};
    float cost{};

    void add(Tile sample, float area) {
        wall += sample.wall * area;
        cost += sample.cost * area;
    }
};

struct Area {
    py::ssize_t first;
    py::ssize_t last;
    float lead;
    float middle;
    float tail;

    float weight(py::ssize_t index) const {
        if (index == first) return lead;
        return index == last ? tail : middle;
    }
};

std::vector<Area> sampling_areas(py::ssize_t source, py::ssize_t destination) {
    const double scale = 1.0 / (double(destination) / source);
    std::vector<Area> areas;
    areas.reserve(destination);
    for (py::ssize_t i = 0; i < destination; ++i) {
        const double left = i * scale;
        const double right = left + scale;
        const double span = std::min(scale, source - left);
        auto first = static_cast<py::ssize_t>(std::floor(left));
        auto last = std::min(source - 1, static_cast<py::ssize_t>(std::floor(right)));
        const auto overlap = [&](py::ssize_t pixel) {
            return std::min({double(pixel) + 1, right, double(source)}) - std::max(double(pixel), left);
        };
        if (overlap(first) <= 1e-3) ++first;
        if (overlap(last) <= 1e-3) --last;
        areas.push_back({first, last, float(overlap(first) / span), float(1 / span), float(overlap(last) / span)});
    }
    return areas;
}

Grid reduce_navigation_grid(const Terrain& terrain, py::ssize_t height, py::ssize_t width,
                            const Grid& wall_table, const Grid& movement_table) {
    const auto cells = terrain.unchecked<2>();
    const auto h = cells.shape(0), w = cells.shape(1);
    if (height <= 0 || width <= 0 || height > h || width > w
        || wall_table.size() != 256 || movement_table.size() != 256) {
        throw std::invalid_argument("Invalid navigation grid or costs");
    }
    std::array<Tile, 256> lookup;
    for (std::size_t i = 0; i < lookup.size(); ++i) {
        lookup[i] = {wall_table.data()[i], movement_table.data()[i]};
    }
    Grid grid({height, width});
    auto* costs = grid.mutable_data();
    std::vector<float> coverage(height * width);
    const auto stride = terrain.strides(1);
    const auto row_stride = terrain.strides(0);
    const auto* data = terrain.data();
    py::gil_scoped_release unlocked;
    if (h % height == 0 && w % width == 0) {
        const auto rows = h / height, columns = w / width;
        const float scale = 1.0f / (rows * columns);
        for (py::ssize_t y = 0; y < height; ++y) {
            for (py::ssize_t x = 0; x < width; ++x) {
                Tile total;
                for (py::ssize_t dy = 0; dy < rows; ++dy) {
                    const auto* row = data + (y * rows + dy) * row_stride + x * columns * stride;
                    for (py::ssize_t dx = 0; dx < columns; ++dx) total.add(lookup[row[dx * stride]], 1.0f);
                }
                costs[y * width + x] = total.cost * scale;
                coverage[y * width + x] = total.wall * scale;
            }
        }
    } else {
        const auto horizontal = sampling_areas(w, width);
        const auto vertical = sampling_areas(h, height);
        std::vector<Tile> row(width), sums(width);
        py::ssize_t cached_row = -1;
        for (py::ssize_t y = 0; y < height; ++y) {
            const auto& area = vertical[y];
            std::fill(sums.begin(), sums.end(), Tile{});
            for (auto sy = area.first; sy <= area.last; ++sy) {
                if (cached_row != sy) {
                    const auto* source = data + sy * row_stride;
                    for (py::ssize_t x = 0; x < width; ++x) {
                        const auto& column = horizontal[x];
                        Tile sum;
                        sum.add(lookup[source[column.first * stride]], column.lead);
                        for (auto sx = column.first + 1; sx < column.last; ++sx) {
                            sum.add(lookup[source[sx * stride]], column.middle);
                        }
                        if (column.last != column.first) sum.add(lookup[source[column.last * stride]], column.tail);
                        row[x] = sum;
                    }
                    cached_row = sy;
                }
                const float weight = area.weight(sy);
                for (py::ssize_t x = 0; x < width; ++x) sums[x].add(row[x], weight);
            }
            for (py::ssize_t x = 0; x < width; ++x) {
                costs[y * width + x] = sums[x].cost;
                coverage[y * width + x] = sums[x].wall;
            }
        }
    }
    apply_footprint(coverage.data(), costs, height, width);
    return grid;
}

bool grids_differ(const Grid& previous, const Grid& current, double tolerance) {
    const auto a = previous.unchecked<2>();
    const auto b = current.unchecked<2>();
    if (a.shape(0) != b.shape(0) || a.shape(1) != b.shape(1)) return true;
    const auto count = current.size();
    const auto* old_costs = previous.data();
    const auto* new_costs = current.data();
    py::ssize_t changed = 0;
    for (py::ssize_t i = 0; i < count; ++i) {
        if (old_costs[i] != new_costs[i] && double(++changed) / count > tolerance) return true;
    }
    return false;
}

}

void bind_grid(py::module_& module) {
    module.def("reduce_navigation_grid", &reduce_navigation_grid);
    module.def("finish_navigation_grid", &finish_navigation_grid, py::arg("coverage"), py::arg("costs").noconvert());
    module.def("grids_differ", &grids_differ, py::arg("previous"), py::arg("current"), py::arg("tolerance") = 0);
}
