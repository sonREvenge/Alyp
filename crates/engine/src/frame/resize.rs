use super::{Frame, Rect};

#[derive(Clone, Copy)]
struct Coefficient {
    left: usize,
    right: usize,
    a: i32,
    b: i32,
}

fn coefficients(src: usize, dst: usize, horizontal: bool) -> Vec<Coefficient> {
    let scale = src as f64 / dst as f64;
    let stride = if horizontal { 3 } else { 1 };
    (0..dst)
        .map(|pos| {
            let p = ((pos as f64 + 0.5) * scale - 0.5) as f32;
            let index = p.floor() as isize;
            let fraction = if horizontal && (index < 0 || index + 1 >= src as isize) {
                0.
            } else {
                p - index as f32
            };
            let clamp = |v: isize| v.clamp(0, src as isize - 1) as usize * stride;
            Coefficient {
                left: clamp(index),
                right: clamp(index + 1),
                a: ((1. - fraction) * 2048.).round_ties_even() as i32,
                b: (fraction * 2048.).round_ties_even() as i32,
            }
        })
        .collect()
}

#[derive(Default)]
pub struct Resize {
    dims: [usize; 4],
    x: Vec<Coefficient>,
    y: Vec<Coefficient>,
    #[cfg(target_arch = "x86_64")]
    groups: Vec<avx2::Group>,
}

impl Resize {
    pub fn letterbox(&mut self, frame: &Frame, buf: &mut Vec<u8>, w: usize, h: usize) -> Rect {
        self.letterbox_in(frame, buf, w, h, None)
    }

    pub(crate) fn letterbox_in(
        &mut self,
        frame: &Frame,
        buf: &mut Vec<u8>,
        w: usize,
        h: usize,
        worker: Option<&rayon::ThreadPool>,
    ) -> Rect {
        let rect = Rect::fit(frame.w, frame.h, w, h);
        let size = w * h * 3;
        buf.resize(size, 114);
        if rect.w != w {
            for row in buf.chunks_exact_mut(w * 3) {
                row[..rect.x * 3].fill(114);
                row[(rect.x + rect.w) * 3..].fill(114);
            }
        }
        if rect.h != h {
            buf[..rect.y * w * 3].fill(114);
            buf[(rect.y + rect.h) * w * 3..].fill(114);
        }
        self.apply(frame, buf, w, rect, worker);
        rect
    }

    pub fn resize_into(&mut self, frame: &Frame, out: &mut [u8], w: usize, h: usize) {
        self.apply(frame, out, w, Rect { x: 0, y: 0, w, h }, None);
    }

    fn apply(
        &mut self,
        frame: &Frame,
        out: &mut [u8],
        stride: usize,
        rect: Rect,
        worker: Option<&rayon::ThreadPool>,
    ) {
        let same = frame.w == rect.w && frame.h == rect.h;
        let half = frame.w == rect.w * 2 && frame.h == rect.h * 2;
        let third = frame.w == rect.w * 3 && frame.h == rect.h * 3;
        let dims = [frame.w, frame.h, rect.w, rect.h];
        #[cfg(target_arch = "x86_64")]
        let fast = std::is_x86_feature_detected!("avx2") && rect.w >= 8;
        if self.dims != dims {
            self.x = coefficients(frame.w, rect.w, true);
            self.y = coefficients(frame.h, rect.h, false);
            #[cfg(target_arch = "x86_64")]
            {
                self.groups = if fast && !same && !half && !third {
                    avx2::plan(&self.x, frame.w * 3)
                } else {
                    Vec::new()
                };
            }
            self.dims = dims;
        }
        let row_bytes = stride * 3;
        let pixels = &mut out[rect.y * row_bytes..(rect.y + rect.h) * row_bytes];
        let draw = |first: usize, rows: &mut [u8]| {
            for (i, row) in rows.chunks_exact_mut(row_bytes).enumerate() {
                let dy = first + i;
                let y = &self.y[dy];
                let block = &mut row[rect.x * 3..(rect.x + rect.w) * 3];
                if same {
                    block.copy_from_slice(frame.row(dy));
                    continue;
                }
                if third {
                    let row = frame.row(y.left);
                    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
                    let offset = neon::third(block, row);
                    #[cfg(target_arch = "x86_64")]
                    let offset = if fast {
                        unsafe { avx2::third(block, row) }
                    } else {
                        0
                    };
                    #[cfg(not(any(
                        target_arch = "x86_64",
                        all(target_arch = "aarch64", target_feature = "neon")
                    )))]
                    let offset = 0;
                    for (dst, src) in block[offset * 3..]
                        .as_chunks_mut::<3>()
                        .0
                        .iter_mut()
                        .zip(row[offset * 9..].as_chunks::<9>().0)
                    {
                        dst.copy_from_slice(&src[3..6]);
                    }
                    continue;
                }
                let top = frame.row(y.left);
                let bottom = frame.row(y.right);
                #[cfg(target_arch = "x86_64")]
                let offset = if fast {
                    if half {
                        unsafe { avx2::half(block, top, bottom) }
                    } else {
                        unsafe { avx2::interpolate(block, top, bottom, &self.groups, y) }
                    }
                } else {
                    0
                };
                #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
                let offset = if half {
                    neon::half(block, top, bottom)
                } else {
                    0
                };
                #[cfg(not(any(
                    target_arch = "x86_64",
                    all(target_arch = "aarch64", target_feature = "neon")
                )))]
                let offset = 0;
                if half {
                    let pixels = block[offset * 3..].as_chunks_mut::<3>().0;
                    let top = top[offset * 6..].as_chunks::<6>().0;
                    let bottom = bottom[offset * 6..].as_chunks::<6>().0;
                    for ((dst, a), b) in pixels.iter_mut().zip(top).zip(bottom) {
                        for channel in 0..3 {
                            let sum = a[channel] as u16
                                + a[channel + 3] as u16
                                + b[channel] as u16
                                + b[channel + 3] as u16;
                            dst[channel] = ((sum + 2) >> 2) as u8;
                        }
                    }
                } else {
                    scalar(&mut block[offset * 3..], top, bottom, &self.x[offset..], y);
                }
            }
        };
        if let Some(worker) = worker
            && !same
            && !half
            && !third
            && rect.h >= 2
            && rect.w * rect.h >= 512 * 512
        {
            let mid = rect.h / 2;
            let (top, bottom) = pixels.split_at_mut(mid * row_bytes);
            worker.in_place_scope(|scope| {
                scope.spawn(|_| draw(0, top));
                draw(mid, bottom);
            });
        } else {
            draw(0, pixels);
        }
    }
}

fn scalar(out: &mut [u8], top: &[u8], bottom: &[u8], columns: &[Coefficient], y: &Coefficient) {
    for (dst, x) in out.as_chunks_mut::<3>().0.iter_mut().zip(columns) {
        let a = &top[x.left..x.left + 3];
        let b = &top[x.right..x.right + 3];
        let c = &bottom[x.left..x.left + 3];
        let d = &bottom[x.right..x.right + 3];
        for channel in 0..3 {
            let u = (a[channel] as i32 * x.a + b[channel] as i32 * x.b) >> 4;
            let v = (c[channel] as i32 * x.a + d[channel] as i32 * x.b) >> 4;
            dst[channel] = ((((u * y.a) >> 16) + ((v * y.b) >> 16) + 2) >> 2) as u8;
        }
    }
}

#[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
mod neon {
    use std::arch::aarch64::*;

    pub(super) fn half(output: &mut [u8], top: &[u8], bottom: &[u8]) -> usize {
        let chunks = output.as_chunks_mut::<24>().0;
        for ((dst, a), b) in chunks
            .iter_mut()
            .zip(top.as_chunks::<48>().0)
            .zip(bottom.as_chunks::<48>().0)
        {
            unsafe {
                let a = vld3q_u8(a.as_ptr());
                let b = vld3q_u8(b.as_ptr());
                let mean = |u, v| vrshrn_n_u16::<2>(vpadalq_u8(vpaddlq_u8(u), v));
                let pixels = uint8x8x3_t(mean(a.0, b.0), mean(a.1, b.1), mean(a.2, b.2));
                vst3_u8(dst.as_mut_ptr(), pixels);
            }
        }
        chunks.len() * 8
    }

    pub(super) fn third(output: &mut [u8], input: &[u8]) -> usize {
        let chunks = output.as_chunks_mut::<48>().0;
        const CENTERS: [u8; 16] = [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31, 34, 37, 40, 43, 46];
        for (dst, src) in chunks.iter_mut().zip(input.as_chunks::<144>().0) {
            unsafe {
                let a = vld3q_u8(src.as_ptr());
                let b = vld3q_u8(src.as_ptr().add(48));
                let c = vld3q_u8(src.as_ptr().add(96));
                let mask = vld1q_u8(CENTERS.as_ptr());
                let pick = |x, y, z| vqtbl3q_u8(uint8x16x3_t(x, y, z), mask);
                let pixels = uint8x16x3_t(
                    pick(a.0, b.0, c.0),
                    pick(a.1, b.1, c.1),
                    pick(a.2, b.2, c.2),
                );
                vst3q_u8(dst.as_mut_ptr(), pixels);
            }
        }
        chunks.len() * 16
    }
}

#[cfg(target_arch = "x86_64")]
mod avx2 {
    use super::Coefficient;
    use std::arch::x86_64::*;
    use wide::bytemuck::cast;

    #[target_feature(enable = "avx2")]
    pub(super) fn third(output: &mut [u8], input: &[u8]) -> usize {
        let chunks = output.as_chunks_mut::<12>().0;
        let left = _mm_setr_epi8(3, 4, 5, 12, 13, 14, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
        let right = _mm_setr_epi8(-1, -1, -1, -1, -1, -1, 3, 4, 5, 12, 13, 14, -1, -1, -1, -1);
        for (dst, src) in chunks.iter_mut().zip(input.as_chunks::<36>().0) {
            let lo = _mm_shuffle_epi8(cast(*src.first_chunk::<16>().unwrap()), left);
            let hi = _mm_shuffle_epi8(cast(*src[18..].first_chunk::<16>().unwrap()), right);
            store(dst, _mm_or_si128(lo, hi));
        }
        chunks.len() * 4
    }

    #[inline]
    #[target_feature(enable = "avx2")]
    fn sum_pairs(src: &[u8; 24]) -> __m256i {
        let bytes = _mm256_set_m128i(
            cast(*src.last_chunk::<16>().unwrap()),
            cast(*src.first_chunk::<16>().unwrap()),
        );
        let pairs = _mm256_setr_epi8(
            0, 3, 1, 4, 2, 5, 6, 9, 7, 10, 8, 11, -1, -1, -1, -1, 4, 7, 5, 8, 6, 9, 10, 13, 11, 14,
            12, 15, -1, -1, -1, -1,
        );
        _mm256_maddubs_epi16(_mm256_shuffle_epi8(bytes, pairs), _mm256_set1_epi8(1))
    }

    #[target_feature(enable = "avx2")]
    pub(super) fn half(output: &mut [u8], top: &[u8], bottom: &[u8]) -> usize {
        let chunks = output.as_chunks_mut::<12>().0;
        for ((dst, a), b) in chunks
            .iter_mut()
            .zip(top.as_chunks::<24>().0)
            .zip(bottom.as_chunks::<24>().0)
        {
            let sum = _mm256_add_epi16(sum_pairs(a), sum_pairs(b));
            write(dst, sum);
        }
        chunks.len() * 4
    }

    #[inline]
    #[target_feature(enable = "avx2")]
    fn write(dst: &mut [u8; 12], sum: __m256i) {
        let compact = _mm_setr_epi8(0, 1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13, -1, -1, -1, -1);
        let mean = _mm256_srli_epi16::<2>(_mm256_add_epi16(sum, _mm256_set1_epi16(2)));
        let pairs = _mm_packus_epi16(
            _mm256_castsi256_si128(mean),
            _mm256_extracti128_si256::<1>(mean),
        );
        store(dst, _mm_shuffle_epi8(pairs, compact));
    }

    #[inline]
    #[target_feature(enable = "avx2")]
    fn store(dst: &mut [u8; 12], rgb: __m128i) {
        dst[..8].copy_from_slice(&_mm_cvtsi128_si64(rgb).to_le_bytes());
        dst[8..].copy_from_slice(&_mm_extract_epi32::<2>(rgb).to_le_bytes());
    }

    pub(super) struct Group {
        offsets: [usize; 4],
        low: [i32; 8],
        high: [i32; 8],
    }

    pub(super) fn plan(columns: &[Coefficient], bytes: usize) -> Vec<Group> {
        columns
            .as_chunks::<4>()
            .0
            .iter()
            .take_while(|g| g[3].left + 8 <= bytes)
            .map(|g| {
                let [a, b, c, d] = g.each_ref().map(|x| x.a | (x.b << 16));
                Group {
                    offsets: g.each_ref().map(|c| c.left),
                    low: [a, a, a, b, c, c, c, d],
                    high: [b, b, b, b, d, d, d, d],
                }
            })
            .collect()
    }

    #[inline]
    #[target_feature(enable = "avx2")]
    fn horizontal(row: &[u8], group: &Group) -> __m256i {
        let [a, b, c, d] = group
            .offsets
            .map(|i| i64::from_ne_bytes(*row[i..].first_chunk::<8>().unwrap()));
        let bytes = _mm256_set_epi64x(d, c, b, a);
        let low = cast(group.low);
        let high = cast(group.high);
        let mask = cast([[0i8, 3, 1, 4, 2, 5, 8, 11, 9, 12, 10, 13, -1, -1, -1, -1]; 2]);
        let pairs = _mm256_shuffle_epi8(bytes, mask);
        let x = _mm256_madd_epi16(_mm256_unpacklo_epi8(pairs, _mm256_setzero_si256()), low);
        let y = _mm256_madd_epi16(_mm256_unpackhi_epi8(pairs, _mm256_setzero_si256()), high);
        _mm256_packs_epi32(_mm256_srli_epi32::<4>(x), _mm256_srli_epi32::<4>(y))
    }

    #[target_feature(enable = "avx2")]
    pub(super) fn interpolate(
        output: &mut [u8],
        top: &[u8],
        bottom: &[u8],
        groups: &[Group],
        y: &Coefficient,
    ) -> usize {
        let ya = _mm256_set1_epi16(y.a as i16);
        let yb = _mm256_set1_epi16(y.b as i16);
        let mut count = 0;
        for (dst, group) in output.as_chunks_mut::<12>().0.iter_mut().zip(groups) {
            let x = horizontal(top, group);
            let y = horizontal(bottom, group);
            let sum = _mm256_add_epi16(_mm256_mulhi_epi16(x, ya), _mm256_mulhi_epi16(y, yb));
            write(dst, sum);
            count += 4;
        }
        count
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_rows_match_serial_resize_with_odd_padding_and_reused_buffers() {
        let worker = rayon::ThreadPoolBuilder::new()
            .num_threads(1)
            .build()
            .unwrap();
        let mut serial = Resize::default();
        let mut split = Resize::default();
        let mut a = Vec::new();
        let mut b = Vec::new();
        for (w, h) in [(1920, 1080), (913, 789), (1603, 913), (1280, 720)] {
            let pixels = (0..w * h * 3).map(|p| (p * 71 + p / 29) as u8).collect();
            let frame = Frame::bgr(w, h, pixels).unwrap();
            let rect = serial.letterbox(&frame, &mut a, 832, 481);
            assert_eq!(
                rect,
                split.letterbox_in(&frame, &mut b, 832, 481, Some(&worker))
            );
            assert!(a == b, "{w}x{h}");
        }
    }

    #[test]
    fn interpolation_matches_scalar_on_crops_and_thin_edges() {
        for (w, h) in [
            (1, 3),
            (3, 1),
            (2, 2),
            (11, 27),
            (57, 37),
            (303, 175),
            (617, 141),
            (94, 22),
            (130, 62),
            (195, 93),
            (141, 33),
            (1280, 720),
            (1536, 768),
            (1920, 1080),
        ] {
            let frame = Frame::bgr(
                w + 1,
                h,
                (0..(w + 1) * h * 3)
                    .map(|p| ((p * 7301) ^ (p / 19)) as u8)
                    .collect(),
            )
            .unwrap()
            .view(Rect { x: 1, y: 0, w, h });
            for (width, height) in [(1, 1), (8, 31), (47, 11), (65, 31), (137, 221), (640, 384)] {
                let mut resize = Resize::default();
                let mut pixels = Vec::new();
                let rect = resize.letterbox(&frame, &mut pixels, width, height);
                let mut reference = vec![114; pixels.len()];
                for (i, y) in resize.y.iter().enumerate() {
                    let offset = 3 * ((i + rect.y) * width + rect.x);
                    scalar(
                        &mut reference[offset..offset + 3 * rect.w],
                        frame.row(y.left),
                        frame.row(y.right),
                        &resize.x,
                        y,
                    );
                }
                assert!(pixels == reference, "from {w}x{h} to {width}x{height}");
            }
        }
    }
}
