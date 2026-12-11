#include <pybind11/numpy.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <stdexcept>
#include <limits>

namespace py = pybind11;

namespace {

constexpr int channels = 14;
constexpr int width = 104;
constexpr int height = 60;
constexpr int scale = 8;
constexpr int half = scale / 2;
constexpr uint8_t unknown = 255;
constexpr float threshold = 0.55f;
constexpr float margin = 0.0001f;
constexpr float cutoff = -10.0f;
const float tail_bound = (channels - 1) * std::exp(cutoff);
const float clear_lead = std::log((channels - 1) * (threshold + 2 * margin) / (1 - threshold - 2 * margin));
const float close_lead = std::log((threshold - margin) / (1 - threshold + margin));
using Scores = std::array<float, channels>;

uint8_t classify(const Scores& scores, float minimum) {
    int best = 0;
    float peak = scores[0], runner = -std::numeric_limits<float>::infinity();
    for (int i = 1; i < channels; ++i) {
        if (scores[i] > peak) {
            runner = peak;
            peak = scores[i];
            best = i;
        } else {
            runner = std::max(runner, scores[i]);
        }
    }
    if (peak - runner >= clear_lead) return static_cast<uint8_t>(best);
    if (peak - runner <= close_lead) return unknown;

    float sum = 0;
    for (float value : scores)
        if (value >= peak + cutoff) sum += std::exp(value - peak);
    if (1.0f / (sum + tail_bound) > minimum + margin) return static_cast<uint8_t>(best);
    if (1.0f / sum < minimum - margin) return unknown;

    sum = 0;
    for (float value : scores)
        sum += std::exp(value - peak);
    return 1.0f / sum >= minimum ? static_cast<uint8_t>(best) : unknown;
}

struct Vertex {
    Scores scores;
    uint8_t label;
};

struct Span {
    int lo;
    int hi;
    int start;
    int end;
    Span(int i, int length) :
        lo(std::max(i - 1, 0)), hi(std::min(i, length - 1)),
        start(std::max(i * scale - half, 0)), end(std::min(i * scale + half, length * scale)) {}
};

void project(const float* logits, uint8_t* output) {
    constexpr int area = width * height;
    constexpr int stride = width * scale;
    std::array<Vertex, width> vertices[2];
    for (int row = 0; row <= height; ++row) {
        if (row < height) {
            auto& current = vertices[row % 2];
            for (int i = 0; i < width; ++i) {
                for (int k = 0; k < channels; ++k)
                    current[i].scores[k] = logits[k * area + row * width + i];
                current[i].label = classify(current[i].scores, threshold + margin);
            }
        }
        const Span rows(row, height);
        const auto& top = vertices[rows.lo % 2];
        const auto& bottom = vertices[rows.hi % 2];
        for (int col = 0; col <= width; ++col) {
            const Span cols(col, width);
            const Vertex& a = top[cols.lo];
            const Vertex& b = top[cols.hi];
            const Vertex& c = bottom[cols.lo];
            const Vertex& d = bottom[cols.hi];
            if (a.label != unknown && a.label == b.label && a.label == c.label && a.label == d.label) {
                for (int y = rows.start; y < rows.end; ++y)
                    std::fill_n(output + y * stride + cols.start, cols.end - cols.start, a.label);
                continue;
            }
            for (int y = rows.start; y < rows.end; ++y) {
                const float v = rows.lo == rows.hi ? 0.5f : (y - rows.start + 0.5f) / scale;
                const auto scores_at = [&](int x) {
                    const float u = cols.lo == cols.hi ? 0.5f : (x - cols.start + 0.5f) / scale;
                    const float wa = (1 - u) * (1 - v), wb = u * (1 - v);
                    const float wc = (1 - u) * v, wd = u * v;
                    Scores values;
                    for (int k = 0; k < channels; ++k)
                        values[k] = (a.scores[k] * wa + b.scores[k] * wb) + (c.scores[k] * wc + d.scores[k] * wd);
                    return values;
                };
                auto* line = output + y * stride;
                const auto left = scores_at(cols.start);
                const auto right = scores_at(cols.end - 1);
                const auto first = classify(left, threshold + margin);
                const auto last = classify(right, threshold + margin);
                if (first != unknown && first == last) {
                    std::fill(line + cols.start, line + cols.end, first);
                    continue;
                }
                line[cols.start] = first == unknown ? classify(left, threshold) : first;
                line[cols.end - 1] = last == unknown ? classify(right, threshold) : last;
                for (int x = cols.start + 1; x < cols.end - 1; ++x)
                    line[x] = classify(scores_at(x), threshold);
            }
        }
    }
}

py::array_t<uint8_t> project_terrain(const py::array_t<float, py::array::c_style>& logits) {
    if (logits.ndim() != 4 || logits.shape(0) != 1 || logits.shape(1) != channels ||
        logits.shape(2) != height || logits.shape(3) != width)
        throw std::invalid_argument("Expected terrain logits with shape [1, 14, 60, 104]");
    py::array_t<uint8_t> mask({height * scale, width * scale});
    {
        py::gil_scoped_release release;
        project(logits.data(), mask.mutable_data());
    }
    return mask;
}

}

void bind_terrain_mask(py::module_& module) {
    module.def("project_terrain", &project_terrain, py::arg("logits").noconvert());
}
