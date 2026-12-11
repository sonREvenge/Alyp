#include <pybind11/numpy.h>
#include <pybind11/stl.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <limits>
#include <stdexcept>
#include <tuple>
#include <utility>
#include <vector>

#if defined(_M_X64) || defined(__SSE2__)
#include <emmintrin.h>
#endif

namespace py = pybind11;

void bind_hud(py::module_& module);
void bind_terrain_mask(py::module_& module);

namespace {

std::vector<std::vector<py::ssize_t>> pose_candidates(
    const py::array_t<float, py::array::forcecast>& output,
    py::ssize_t classes,
    float threshold
) {
    const auto values = output.unchecked<3>();
    if (values.shape(0) != 1 || classes < 1 || classes > values.shape(1) - 4) {
        throw std::invalid_argument("Unexpected pose model output shape");
    }
    std::vector<std::vector<py::ssize_t>> groups(classes);
    const auto anchors = values.shape(2);
#if defined(_M_X64) || defined(__SSE2__)
    constexpr auto float_bytes = static_cast<py::ssize_t>(sizeof(float));
    const auto* data = output.data();
    const auto row_stride = output.strides(1) / float_bytes;
    const bool contiguous_rows = output.strides(2) == float_bytes && output.strides(1) % float_bytes == 0;
#endif
    py::gil_scoped_release unlocked;
    const auto consider = [&](py::ssize_t anchor) {
        py::ssize_t best = 0;
        float confidence = values(0, 4, anchor);
        for (py::ssize_t cls = 1; cls < classes; ++cls) {
            const float score = values(0, 4 + cls, anchor);
            if (score > confidence) {
                best = cls;
                confidence = score;
            }
        }
        if (!(confidence >= threshold)) {
            return;
        }
        for (py::ssize_t field = 0; field < values.shape(1); ++field) {
            if (!std::isfinite(values(0, field, anchor))) {
                return;
            }
        }
        groups[best].push_back(anchor);
    };
    py::ssize_t anchor = 0;
#if defined(_M_X64) || defined(__SSE2__)
    if (contiguous_rows) {
        const __m128 limit = _mm_set1_ps(threshold);
        for (; anchor + 4 <= anchors; anchor += 4) {
            __m128 accepted = _mm_cmpge_ps(_mm_loadu_ps(data + 4 * row_stride + anchor), limit);
            for (py::ssize_t field = 5; field < 4 + classes; ++field) {
                const auto scores = _mm_loadu_ps(data + field * row_stride + anchor);
                accepted = _mm_or_ps(accepted, _mm_cmpge_ps(scores, limit));
            }
            const auto lanes = _mm_movemask_ps(accepted);
            if (!lanes) {
                continue;
            }
            for (int lane = 0; lane < 4; ++lane) {
                if (lanes & (1 << lane)) {
                    consider(anchor + lane);
                }
            }
        }
    }
#endif
    for (; anchor < anchors; ++anchor) {
        consider(anchor);
    }
    return groups;
}

struct PoseCandidate {
    py::ssize_t anchor;
    float score;
    float x;
    float y;
    float width;
    float height;
};

bool overlaps(const PoseCandidate& a, const PoseCandidate& b) {
    const double area = double(a.width) * a.height + double(b.width) * b.height;
    if (area <= std::numeric_limits<double>::epsilon()) return true;
    const double width = std::min(double(a.x) + a.width, double(b.x) + b.width)
        - std::max(a.x, b.x);
    const double height = std::min(double(a.y) + a.height, double(b.y) + b.height)
        - std::max(a.y, b.y);
    if (width <= 0 || height <= 0) return false;
    const double intersection = width * height;
    const float complement = static_cast<float>(1 - intersection / (area - intersection));
    return 1.0f - complement > 0.55f;
}

using Point = std::pair<double, double>;
using Box = std::tuple<double, double, double, double>;
using Pose = std::tuple<py::ssize_t, float, Point, Box>;

std::vector<Pose> decode_pose(
    const py::array_t<float>& output,
    py::ssize_t classes,
    float threshold,
    const std::tuple<int, int, int, int>& transform
) {
    const auto fields = output.unchecked<3>();
    const auto [left, top, width, height] = transform;
    if (classes > fields.shape(1) - 7 || width <= 0 || height <= 0) {
        throw std::invalid_argument("Invalid pose model output or viewport");
    }
    const auto groups = pose_candidates(output, classes, threshold);
    const auto keypoint = fields.shape(1) - 3;
    const auto map_x = [&](float x) { return std::clamp((double(x) - left) / width, 0.0, 1.0); };
    const auto map_y = [&](float y) { return std::clamp((double(y) - top) / height, 0.0, 1.0); };
    std::vector<Pose> poses;
    std::vector<PoseCandidate> candidates;
    py::gil_scoped_release unlocked;
    for (py::ssize_t cls = 0; cls < classes; ++cls) {
        candidates.clear();
        for (const auto anchor : groups[cls]) {
            const float score = fields(0, 4 + cls, anchor);
            if (score <= 0) continue;
            const float w = fields(0, 2, anchor), h = fields(0, 3, anchor);
            candidates.push_back({anchor, score, fields(0, 0, anchor) - w * 0.5f,
                                  fields(0, 1, anchor) - h * 0.5f, w, h});
        }
        std::sort(candidates.begin(), candidates.end(), [](const auto& a, const auto& b) {
            return a.score == b.score ? a.anchor < b.anchor : a.score > b.score;
        });
        auto kept = candidates.begin();
        for (const auto candidate : candidates) {
            if (std::any_of(candidates.begin(), kept, [&](const auto& previous) {
                return overlaps(candidate, previous);
            })) continue;
            *kept++ = candidate;
            const auto [anchor, score, x, y, w, h] = candidate;
            const Point point = fields(0, keypoint + 2, anchor) >= 0.4f
                ? Point{map_x(fields(0, keypoint, anchor)), map_y(fields(0, keypoint + 1, anchor))}
                : Point{map_x(x + w * 0.5f), map_y(y + h)};
            poses.emplace_back(cls, score, point, Box{map_x(x), map_y(y), map_x(x + w), map_y(y + h)});
        }
    }
    std::stable_sort(poses.begin(), poses.end(), [](const auto& a, const auto& b) {
        return std::get<1>(a) > std::get<1>(b);
    });
    return poses;
}

constexpr float rgb_scale = 1.0f / 255.0f;

void write_packed_rgb(const std::uint8_t* input, float* red, float* green, float* blue, py::ssize_t count) {
    py::ssize_t i = 0;
#if defined(_M_X64) || defined(__SSE2__)
    const auto factor = _mm_set1_ps(rgb_scale);
    const auto channel_mask = _mm_set1_epi32(255);
    const auto pixel0 = _mm_set_epi32(0, 0, 0, 0x00ffffff);
    const auto pixel1 = _mm_set_epi32(0, 0, 0x00ffffff, 0);
    const auto pixel2 = _mm_set_epi32(0, 0x00ffffff, 0, 0);
    const auto pixel3 = _mm_set_epi32(0x00ffffff, 0, 0, 0);
    const auto store = [&](float* plane, __m128i values) {
        _mm_storeu_ps(plane, _mm_mul_ps(_mm_cvtepi32_ps(_mm_and_si128(values, channel_mask)), factor));
    };
    for (; i + 6 <= count; i += 4) {
        const auto colors = _mm_loadu_si128(reinterpret_cast<const __m128i*>(input + 3 * i));
        const auto first = _mm_or_si128(_mm_and_si128(colors, pixel0),
                                        _mm_and_si128(_mm_slli_si128(colors, 1), pixel1));
        const auto second = _mm_or_si128(_mm_and_si128(_mm_slli_si128(colors, 2), pixel2),
                                         _mm_and_si128(_mm_slli_si128(colors, 3), pixel3));
        const auto pixels = _mm_or_si128(first, second);
        store(blue + i, pixels);
        store(green + i, _mm_srli_epi32(pixels, 8));
        store(red + i, _mm_srli_epi32(pixels, 16));
    }
#endif
    for (; i < count; ++i) {
        red[i] = input[3 * i + 2] * rgb_scale;
        green[i] = input[3 * i + 1] * rgb_scale;
        blue[i] = input[3 * i] * rgb_scale;
    }
}

void write_rgb_tensor(const py::array_t<std::uint8_t>& canvas, py::array_t<float, py::array::c_style>& tensor) {
    const auto image = canvas.unchecked<3>();
    const auto output = tensor.mutable_unchecked<4>();
    const auto height = image.shape(0), width = image.shape(1);
    if (image.shape(2) != 3 || output.shape(0) != 1 || output.shape(1) != 3
        || output.shape(2) != height || output.shape(3) != width) {
        throw std::invalid_argument("RGB tensor must have shape (1, 3, height, width)");
    }
    if (!height || !width) return;
    const auto count = height * width;
    const auto* input = canvas.data();
    auto* red = tensor.mutable_data();
    auto* green = red + count;
    auto* blue = green + count;
    const auto stride = canvas.strides(0);
    const bool packed = canvas.strides(1) == 3 && canvas.strides(2) == 1;
    py::gil_scoped_release unlocked;
    if (packed && stride == width * 3) {
        write_packed_rgb(input, red, green, blue, count);
        return;
    }
    for (py::ssize_t y = 0; y < height; ++y) {
        const auto offset = y * width;
        if (packed) {
            write_packed_rgb(input + y * stride, red + offset, green + offset, blue + offset, width);
            continue;
        }
        for (py::ssize_t x = 0; x < width; ++x) {
            red[offset + x] = image(y, x, 2) * rgb_scale;
            green[offset + x] = image(y, x, 1) * rgb_scale;
            blue[offset + x] = image(y, x, 0) * rgb_scale;
        }
    }
}

py::array_t<float> block_sums(const py::array_t<std::uint8_t>& region, int step) {
    if (region.ndim() != 3 || region.shape(2) != 3 || step < 1 || step > 64) {
        throw std::invalid_argument("Expected a BGR region and a block size from 1 to 64");
    }
    const auto height = region.shape(0) / step;
    const auto width = region.shape(1) / step;
    py::array_t<float> output(std::array<py::ssize_t, 3>{height, width, 3});
    const auto image = region.unchecked<3>();
    auto* out = output.mutable_data();
    py::gil_scoped_release unlocked;
    for (py::ssize_t y = 0; y < height; ++y) {
        for (py::ssize_t x = 0; x < width; ++x) {
            unsigned b = 0, g = 0, r = 0;
            for (int dy = 0; dy < step; ++dy) {
                for (int dx = 0; dx < step; ++dx) {
                    b += image(y * step + dy, x * step + dx, 0);
                    g += image(y * step + dy, x * step + dx, 1);
                    r += image(y * step + dy, x * step + dx, 2);
                }
            }
            *out++ = static_cast<float>(b);
            *out++ = static_cast<float>(g);
            *out++ = static_cast<float>(r);
        }
    }
    return output;
}

py::array_t<float> ocr_tensor(
    const py::array_t<std::uint8_t, py::array::c_style>& image,
    const py::array_t<float, py::array::c_style>& levels
) {
    if (image.ndim() != 3 || image.shape(2) != 3 ||
        levels.ndim() != 2 || levels.shape(0) != 3 || levels.shape(1) != 256) {
        throw std::invalid_argument("Expected a BGR image and three normalization tables");
    }
    const py::ssize_t count = image.size() / 3;
    py::array_t<float> output(std::array<py::ssize_t, 4>{1, 3, image.shape(0), image.shape(1)});
    const auto* source = image.data();
    const auto* table = levels.data();
    auto* dest = output.mutable_data();
    py::gil_scoped_release unlocked;
    for (py::ssize_t i = 0; i < count; ++i) {
        dest[i] = table[source[3 * i]];
        dest[i + count] = table[256 + source[3 * i + 1]];
        dest[i + 2 * count] = table[512 + source[3 * i + 2]];
    }
    return output;
}

py::array bgr_plane(const py::buffer& plane, py::ssize_t width, py::ssize_t height, py::ssize_t stride) {
    const py::memoryview owner(plane);
    const auto buffer = py::reinterpret_borrow<py::buffer>(owner).request();
    if (width <= 0 || height <= 0 || buffer.ndim != 1 || buffer.itemsize != 1
        || buffer.strides[0] != 1 || stride < 0 || width > stride / 3
        || buffer.size < width * 3 || height - 1 > (buffer.size - width * 3) / stride) {
        throw std::invalid_argument("Invalid BGR video plane");
    }
    const std::array<py::ssize_t, 3> shape{height, width, 3};
    const std::array<py::ssize_t, 3> strides{stride, 3, 1};
    py::array view(py::dtype::of<std::uint8_t>(), shape, strides, buffer.ptr, owner);
    view.attr("setflags")(false);
    return view;
}

py::array_t<std::uint8_t> terrain_mask(
    const py::array_t<std::uint8_t>& ids,
    const py::array_t<float>& confidence,
    float threshold
) {
    const auto labels = ids.unchecked<2>();
    const auto scores = confidence.unchecked<2>();
    const auto height = labels.shape(0), width = labels.shape(1);
    if (height != scores.shape(0) || width != scores.shape(1)) {
        throw std::invalid_argument("Terrain scores and classes must have the same shape");
    }
    py::array_t<std::uint8_t> result({height, width});
    if (!height || !width) return result;
    auto* mask = result.mutable_data();
#if defined(_M_X64) || defined(__SSE2__)
    const bool contiguous_rows = ids.strides(1) == 1 && confidence.strides(1) == sizeof(float);
    const auto limit = _mm_set1_ps(threshold);
#endif
    py::gil_scoped_release unlocked;
    for (py::ssize_t y = 0; y < height; ++y) {
        py::ssize_t x = 0;
#if defined(_M_X64) || defined(__SSE2__)
        if (contiguous_rows) {
            const auto rejected = [&](py::ssize_t column) {
                return _mm_castps_si128(_mm_cmpnge_ps(_mm_loadu_ps(&scores(y, column)), limit));
            };
            for (; x + 16 <= width; x += 16) {
                const auto first = _mm_packs_epi32(rejected(x), rejected(x + 4));
                const auto second = _mm_packs_epi32(rejected(x + 8), rejected(x + 12));
                const auto invalid = _mm_packs_epi16(first, second);
                const auto classes = _mm_loadu_si128(reinterpret_cast<const __m128i*>(&labels(y, x)));
                _mm_storeu_si128(reinterpret_cast<__m128i*>(mask + x), _mm_or_si128(classes, invalid));
            }
        }
#endif
        for (; x < width; ++x) mask[x] = scores(y, x) >= threshold ? labels(y, x) : 255;
        mask += width;
    }
    return result;
}

bool scene_within_limits(
    const py::array_t<std::uint8_t>& first,
    const py::array_t<std::uint8_t>& second,
    double mean_limit,
    int peak_limit
) {
    const auto a = first.unchecked<3>();
    const auto b = second.unchecked<3>();
    for (int axis = 0; axis < 3; ++axis) {
        if (a.shape(axis) != b.shape(axis)) {
            throw std::invalid_argument("Scene samples must have the same shape");
        }
    }
    const auto size = first.size();
    if (!size || peak_limit <= 0) {
        return false;
    }
    std::uint64_t total = 0;
    if ((first.flags() & py::array::c_style) && (second.flags() & py::array::c_style)) {
        const auto* left = first.data();
        const auto* right = second.data();
        py::ssize_t i = 0;
#if defined(_M_X64) || defined(__SSE2__)
        const auto upper = _mm_set1_epi8(static_cast<char>(peak_limit <= 255 ? peak_limit - 1 : 255));
        auto sums = _mm_setzero_si128();
        for (; i + 16 <= size; i += 16) {
            const auto lhs = _mm_loadu_si128(reinterpret_cast<const __m128i*>(left + i));
            const auto rhs = _mm_loadu_si128(reinterpret_cast<const __m128i*>(right + i));
            if (peak_limit <= 255) {
                const auto delta = _mm_or_si128(_mm_subs_epu8(lhs, rhs), _mm_subs_epu8(rhs, lhs));
                if (_mm_movemask_epi8(_mm_cmpeq_epi8(delta, _mm_min_epu8(delta, upper))) != 0xffff) {
                    return false;
                }
            }
            sums = _mm_add_epi64(sums, _mm_sad_epu8(lhs, rhs));
        }
        std::uint64_t lanes[2];
        _mm_storeu_si128(reinterpret_cast<__m128i*>(lanes), sums);
        total = lanes[0] + lanes[1];
#endif
        for (; i < size; ++i) {
            const int delta = std::abs(int(left[i]) - int(right[i]));
            if (delta >= peak_limit) return false;
            total += delta;
        }
    } else {
        for (py::ssize_t y = 0; y < a.shape(0); ++y) {
            for (py::ssize_t x = 0; x < a.shape(1); ++x) {
                for (py::ssize_t c = 0; c < a.shape(2); ++c) {
                    const int delta = std::abs(int(a(y, x, c)) - int(b(y, x, c)));
                    if (delta >= peak_limit) return false;
                    total += delta;
                }
            }
        }
    }
    return total < mean_limit * size;
}

bool same_canvas(const py::array_t<std::uint8_t>& first, const py::array_t<std::uint8_t>& second) {
    const auto a = first.unchecked<3>();
    const auto b = second.unchecked<3>();
    for (int axis = 0; axis < 3; ++axis) {
        if (a.shape(axis) != b.shape(axis)) return false;
    }
    const auto bytes = first.size();
    if (!bytes) return true;
    const auto row_bytes = a.shape(1) * a.shape(2);
    if (!(first.flags() & py::array::c_style) || !(second.flags() & py::array::c_style)) {
        const bool packed = first.strides(2) == 1 && second.strides(2) == 1
            && first.strides(1) == a.shape(2) && second.strides(1) == a.shape(2);
        for (py::ssize_t y = 0; y < a.shape(0); ++y) {
            if (packed) {
                if (std::memcmp(&a(y, 0, 0), &b(y, 0, 0), row_bytes) != 0) return false;
                continue;
            }
            for (py::ssize_t x = 0; x < a.shape(1); ++x)
                for (py::ssize_t c = 0; c < a.shape(2); ++c)
                    if (a(y, x, c) != b(y, x, c)) return false;
        }
        return true;
    }
    const auto middle = (a.shape(0) / 2) * row_bytes;
    const auto* left = first.data();
    const auto* right = second.data();
    if (std::memcmp(left + middle, right + middle, row_bytes) != 0) return false;
    py::ssize_t i = 0;
#if defined(_M_X64) || defined(__SSE2__)
    const auto difference = [&](py::ssize_t offset) {
        return _mm_xor_si128(
            _mm_loadu_si128(reinterpret_cast<const __m128i*>(left + offset)),
            _mm_loadu_si128(reinterpret_cast<const __m128i*>(right + offset))
        );
    };
    for (; i + 64 <= bytes; i += 64) {
        const auto first_half = _mm_or_si128(difference(i), difference(i + 16));
        const auto second_half = _mm_or_si128(difference(i + 32), difference(i + 48));
        const auto delta = _mm_or_si128(first_half, second_half);
        if (_mm_movemask_epi8(_mm_cmpeq_epi8(delta, _mm_setzero_si128())) != 0xffff) {
            return false;
        }
    }
#endif
    return std::memcmp(left + i, right + i, bytes - i) == 0;
}

}

PYBIND11_MODULE(_vision_native, module) {
    bind_hud(module);
    bind_terrain_mask(module);
    module.def("decode_pose", &decode_pose);
    module.def("write_rgb_tensor", &write_rgb_tensor, py::arg("canvas"), py::arg("tensor").noconvert());
    module.def("ocr_tensor", &ocr_tensor, py::arg("image").noconvert(), py::arg("levels").noconvert());
    module.def("block_sums", &block_sums, py::arg("region").noconvert(), py::arg("step"));
    module.def("bgr_plane", &bgr_plane);
    module.def("terrain_mask", &terrain_mask);
    module.def("scene_within_limits", &scene_within_limits,
               py::arg("first"), py::arg("second"), py::arg("mean_limit"), py::arg("peak_limit") = 256);
    module.def("same_canvas", &same_canvas);
}
