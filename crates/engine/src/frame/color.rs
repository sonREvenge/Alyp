pub(super) fn swap_rb(bytes: &mut [u8]) {
    #[cfg(target_arch = "x86_64")]
    if std::is_x86_feature_detected!("avx2") {
        return unsafe { x86::swap_avx2(bytes) };
    }
    #[cfg(target_arch = "x86_64")]
    if std::is_x86_feature_detected!("ssse3") {
        return unsafe { x86::swap(bytes) };
    }
    #[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
    let bytes = neon(bytes);
    scalar(bytes);
}

fn scalar(bytes: &mut [u8]) {
    for pixel in bytes.as_chunks_mut::<3>().0 {
        pixel.swap(0, 2);
    }
}

#[cfg(all(target_arch = "aarch64", target_feature = "neon"))]
fn neon(bytes: &mut [u8]) -> &mut [u8] {
    use std::arch::aarch64::{uint8x16x3_t, vld3q_u8, vst3q_u8};
    let (blocks, tail) = bytes.as_chunks_mut::<48>();
    for pixels in blocks {
        unsafe {
            let uint8x16x3_t(b, g, r) = vld3q_u8(pixels.as_ptr());
            vst3q_u8(pixels.as_mut_ptr(), uint8x16x3_t(r, g, b));
        }
    }
    tail
}

#[cfg(target_arch = "x86_64")]
mod x86 {
    use std::arch::x86_64::*;
    use wide::bytemuck::cast;

    const fn mask(output: usize, input: usize) -> [u8; 16] {
        let mut offsets = [0xff; 16];
        let mut i = 0;
        while i < 16 {
            let dst = output * 16 + i;
            let src = dst / 3 * 3 + 2 - dst % 3;
            if src / 16 == input {
                offsets[i] = (src % 16) as u8;
            }
            i += 1;
        }
        offsets
    }

    #[inline]
    #[target_feature(enable = "ssse3")]
    fn select<const OUTPUT: usize, const INPUT: usize>(lane: __m128i) -> __m128i {
        _mm_shuffle_epi8(lane, cast(const { mask(OUTPUT, INPUT) }))
    }

    #[target_feature(enable = "ssse3")]
    pub(super) fn swap(bytes: &mut [u8]) {
        let (blocks, tail) = bytes.as_chunks_mut::<48>();
        for pixels in blocks {
            let [a, b, c]: [__m128i; 3] = cast(*pixels);
            let first = _mm_or_si128(select::<0, 0>(a), select::<0, 1>(b));
            let middle = _mm_or_si128(
                _mm_or_si128(select::<1, 0>(a), select::<1, 1>(b)),
                select::<1, 2>(c),
            );
            let last = _mm_or_si128(select::<2, 1>(b), select::<2, 2>(c));
            *pixels = cast([first, middle, last]);
        }
        super::scalar(tail);
    }

    #[inline]
    #[target_feature(enable = "avx2")]
    fn select_pair<const OUTPUT: usize, const INPUT: usize>(lanes: __m256i) -> __m256i {
        _mm256_shuffle_epi8(lanes, cast(const { [mask(OUTPUT, INPUT); 2] }))
    }

    #[target_feature(enable = "avx2")]
    pub(super) fn swap_avx2(bytes: &mut [u8]) {
        let (blocks, tail) = bytes.as_chunks_mut::<96>();
        for pixels in blocks {
            let [a, b, c, d, e, f]: [__m128i; 6] = cast(*pixels);
            let a = _mm256_set_m128i(d, a);
            let b = _mm256_set_m128i(e, b);
            let c = _mm256_set_m128i(f, c);
            let first = _mm256_or_si256(select_pair::<0, 0>(a), select_pair::<0, 1>(b));
            let middle = _mm256_or_si256(
                _mm256_or_si256(select_pair::<1, 0>(a), select_pair::<1, 1>(b)),
                select_pair::<1, 2>(c),
            );
            let last = _mm256_or_si256(select_pair::<2, 1>(b), select_pair::<2, 2>(c));
            *pixels = cast([
                _mm256_castsi256_si128(first),
                _mm256_castsi256_si128(middle),
                _mm256_castsi256_si128(last),
                _mm256_extracti128_si256::<1>(first),
                _mm256_extracti128_si256::<1>(middle),
                _mm256_extracti128_si256::<1>(last),
            ]);
        }
        swap(tail);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swapping_channels_preserves_every_other_byte_including_unaligned_tails() {
        let data: Vec<u8> = (0..512).map(|i| (i * 127) as u8).collect();
        for start in 0..16 {
            for length in 0..128 {
                let mut expected = data.clone();
                let mut pixels = data.clone();
                let range = start..start + length * 3;
                scalar(&mut expected[range.clone()]);
                swap_rb(&mut pixels[range.clone()]);
                assert_eq!(pixels, expected);
                swap_rb(&mut pixels[range]);
                assert_eq!(pixels, data);
            }
        }
    }
}
