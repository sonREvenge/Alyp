#include <pybind11/numpy.h>
#include <pybind11/stl.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <optional>
#include <utility>

namespace py = pybind11;

namespace {

using Coord = py::ssize_t;
using Image = py::array_t<std::uint8_t>;
using Point = std::pair<double, double>;

constexpr int color_scale = 4096;

constexpr std::array<int, 256> color_divisors(int numerator) {
    std::array<int, 256> table{};
    for (int i = 1; i < 256; ++i) {
        const int whole = numerator / i;
        const int doubled_remainder = 2 * (numerator % i);
        table[i] = whole + (doubled_remainder > i || (doubled_remainder == i && whole % 2 == 1));
    }
    return table;
}

constexpr auto saturation_divisors = color_divisors(255 * color_scale);
constexpr auto hue_divisors = color_divisors(30 * color_scale);

struct HsvRange {
    int hue_min;
    int hue_max;
    int saturation_min;
    int saturation_max;
    int value_min;
    int value_max;

    bool matches(int b, int g, int r) const {
        const int value = std::max(b, std::max(g, r));
        if (value < value_min || value > value_max) return false;
        const int delta = value - std::min(b, std::min(g, r));
        const int saturation = (delta * saturation_divisors[value] + color_scale / 2) / color_scale;
        if (saturation < saturation_min || saturation > saturation_max) return false;
        const int sector = value == r ? g - b : value == g ? b - r + 2 * delta : r - g + 4 * delta;
        int hue = sector * hue_divisors[delta] + color_scale / 2;
        if (hue < 0) hue += 180 * color_scale;
        return hue >= hue_min * color_scale && hue < (hue_max + 1) * color_scale;
    }
};

struct Pixels {
    explicit Pixels(const Image& image)
        : data(image.data()), height(image.shape(0)), width(image.shape(1)),
          row_stride(image.strides(0)), pixel_stride(image.strides(1)), channel_stride(image.strides(2)) {}

    const std::uint8_t* data;
    Coord height, width, row_stride, pixel_stride, channel_stride;
};

Pixels pixels(const Image& image) {
    if (image.ndim() != 3 || image.shape(2) != 3) {
        throw std::invalid_argument("Expected a BGR frame");
    }
    return Pixels(image);
}

struct Region {
    Coord left, top, right, bottom, stride = 1;

    Coord columns() const { return (right - left + stride - 1) / stride; }
    Coord rows() const { return (bottom - top + stride - 1) / stride; }
};

Coord count_row(const Pixels& frame, const Region& region, Coord y, const HsvRange& color) {
    const auto* row = frame.data + y * frame.row_stride;
    Coord matches = 0;
    for (Coord x = region.left; x < region.right; x += region.stride) {
        const auto* pixel = row + x * frame.pixel_stride;
        matches += color.matches(pixel[0], pixel[frame.channel_stride], pixel[2 * frame.channel_stride]);
    }
    return matches;
}

bool charged(const Image& image, Point point, std::pair<int, int> hue, double radius) {
    const auto frame = pixels(image);
    const auto hue_min = std::max(0, hue.first), hue_max = std::min(179, hue.second);
    if (hue_min > hue_max) return false;
    if (!std::isfinite(point.first) || !std::isfinite(point.second) || !std::isfinite(radius)) {
        throw std::invalid_argument("Invalid ability region");
    }
    const auto x = static_cast<Coord>(std::clamp(point.first, 0.0, 1.0) * frame.width);
    const auto y = static_cast<Coord>(std::clamp(point.second, 0.0, 1.0) * frame.height);
    const double extent = std::max(frame.width, frame.height);
    const auto r = static_cast<Coord>(std::max(2.0, std::min(extent, std::nearbyint(radius * frame.height))));
    const Region region{std::max(Coord{0}, x - r), std::max(Coord{0}, y - r),
                        std::min(frame.width, x + r + 1), std::min(frame.height, y + r + 1)};
    const auto columns = region.columns();
    Coord remaining = region.rows() * columns;
    const auto needed = static_cast<Coord>(remaining * 0.23) + 1;
    const HsvRange color{hue_min, hue_max, 120, 255, 125, 255};
    Coord matches = 0;
    py::gil_scoped_release unlocked;
    for (Coord row = region.top; row < region.bottom; ++row) {
        matches += count_row(frame, region, row, color);
        remaining -= columns;
        if (matches >= needed) return true;
        if (matches + remaining < needed) return false;
    }
    return false;
}

double glow_coverage(const Pixels& frame, const Region& region, double minimum) {
    const auto columns = region.columns();
    const auto total = columns * region.rows();
    if (!total) return 0;
    const HsvRange blue{82, 111, 65, 255, 145, 255};
    Coord matches = 0, remaining = total;
    for (Coord row = region.top; row < region.bottom; row += region.stride) {
        matches += count_row(frame, region, row, blue);
        remaining -= columns;
        if (double(matches + remaining) / total < minimum) return 0;
    }
    return double(matches) / total;
}

bool ball_possession_glow(const Image& image) {
    const auto frame = pixels(image);
    const auto stride = static_cast<Coord>(std::max(1.0, std::nearbyint(frame.height / 180.0)));
    const auto x = [&](double fraction) { return static_cast<Coord>(std::nearbyint(frame.width * fraction)); };
    const auto y = [&](double fraction) { return static_cast<Coord>(std::nearbyint(frame.height * fraction)); };
    const auto band = [&](double top, double bottom, double minimum, double combined) {
        const double left = glow_coverage(frame, {x(0.007), y(top), x(0.045), y(bottom), stride}, minimum);
        if (left < minimum) return false;
        const double right = glow_coverage(frame, {x(0.955), y(top), x(0.993), y(bottom), stride}, minimum);
        return right >= minimum && left + right >= combined;
    };
    py::gil_scoped_release unlocked;
    return band(0.74, 0.98, 0.24, 0.72) && band(0.08, 0.32, 0.22, 0.44);
}

std::optional<Point> gas_direction(const Image& image, Coord px, Coord py, double min_density) {
    const auto frame = pixels(image);
    constexpr HsvRange gas{30, 57, 90, 114, 221, 235};
    constexpr int min_gas_green = 219;
    Coord left = 0, top = 0, total = 0;
    py::gil_scoped_release unlocked;
    for (Coord y = 0; y < frame.height; ++y) {
        const auto* row = frame.data + y * frame.row_stride;
        Coord in_row = 0;
        for (Coord x = 0; x < frame.width; ++x) {
            const auto* p = row + x * frame.pixel_stride;
            const int green = p[frame.channel_stride];
            if (green < min_gas_green || green > gas.value_max) continue;
            if (!gas.matches(p[0], green, p[2 * frame.channel_stride])) continue;
            left += x < px;
            ++in_row;
        }
        if (y < py) top += in_row;
        total += in_row;
    }
    if (!total) return std::nullopt;
    const auto difference = [total, min_density](Coord before, Coord split, Coord length, Coord cross) {
        if (split <= 0 || split >= length) return 0.0;
        const double a = double(before) / (split * cross);
        const double b = double(total - before) / ((length - split) * cross);
        return (b > min_density ? b : 0.0) - (a > min_density ? a : 0.0);
    };
    const double dx = difference(left, px, frame.width, frame.height);
    const double dy = difference(top, py, frame.height, frame.width);
    if (dx == 0 && dy == 0) return std::nullopt;
    return Point{dx, dy};
}

struct ColorStats {
    Coord size{};
    std::array<double, 3> mean{}, deviation{};
};

ColorStats sample_colors(const Pixels& frame, Region sample) {
    ColorStats result;
    result.size = sample.rows() * sample.columns();
    if (!result.size) return result;
    std::array<std::uint64_t, 3> sums{}, squares{};
    for (Coord y = sample.top; y < sample.bottom; y += sample.stride) {
        const auto* row = frame.data + y * frame.row_stride;
        for (Coord x = sample.left; x < sample.right; x += sample.stride) {
            const auto* pixel = row + x * frame.pixel_stride;
            for (int c = 0; c < 3; ++c) {
                const auto value = pixel[c * frame.channel_stride];
                sums[c] += value;
                squares[c] += value * value;
            }
        }
    }
    const auto scale = 1.0 / result.size;
    for (int c = 0; c < 3; ++c) {
        result.mean[c] = sums[c] * scale;
        result.deviation[c] = std::sqrt(std::max(0.0, squares[c] * scale - result.mean[c] * result.mean[c]));
    }
    return result;
}

bool connection_panel(const Image& image) {
    const auto frame = pixels(image);
    const auto x = [&](double value) { return static_cast<Coord>(frame.width * value); };
    const auto y = [&](double value) { return static_cast<Coord>(frame.height * value); };
    const Region center{x(0.48), y(0.43), x(0.66), y(0.60), 8};
    py::gil_scoped_release unlocked;
    const auto middle = sample_colors(frame, center);
    if (!middle.size || std::any_of(middle.mean.begin(), middle.mean.end(), [](double value) {
        return value < 12 || value > 58;
    })) return false;
    if (*std::max_element(middle.deviation.begin(), middle.deviation.end()) > 5) {
        const auto right = sample_colors(frame, {x(0.67), y(0.53), x(0.73), y(0.59), 8});
        if (!right.size || *std::max_element(right.deviation.begin(), right.deviation.end()) > 5) return false;
        std::array<int, 3> low, high;
        for (int c = 0; c < 3; ++c) {
            low[c] = static_cast<int>(std::nearbyint(right.mean[c] - 6));
            high[c] = static_cast<int>(std::nearbyint(right.mean[c] + 6));
        }
        Coord count = 0;
        for (Coord row = center.top; row < center.bottom; row += center.stride) {
            const auto* line = frame.data + row * frame.row_stride;
            for (Coord col = center.left; col < center.right; col += center.stride) {
                const auto* p = line + col * frame.pixel_stride;
                const auto g = p[frame.channel_stride], r = p[2 * frame.channel_stride];
                count += p[0] >= low[0] && p[0] <= high[0] && g >= low[1] && g <= high[1]
                    && r >= low[2] && r <= high[2];
            }
        }
        if (count < 0.85 * middle.size) return false;
    }
    const auto above = sample_colors(frame, {x(0.48), y(0.26), x(0.66), y(0.34), 8});
    if (!above.size) return false;
    for (int c = 0; c < 3; ++c) {
        if (std::abs(middle.mean[c] - above.mean[c]) >= 8) return true;
    }
    return false;
}

}

void bind_hud(py::module_& module) {
    module.def("charged", &charged, py::arg("frame"), py::arg("point"), py::arg("hue"), py::arg("radius") = 0.035);
    module.def("ball_possession_glow", &ball_possession_glow);
    module.def("gas_direction", &gas_direction);
    module.def("connection_panel", &connection_panel);
}
