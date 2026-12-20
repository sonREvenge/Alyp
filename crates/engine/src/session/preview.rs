use crate::{
    frame::Frame,
    overlay::{PREVIEW, render},
    settings::Point,
    vision::Detection,
};
use anyhow::Result;
use once_cell::sync::OnceCell;
use std::sync::Arc;

pub(super) struct Picture {
    pub frame: Frame,
    pub objects: Vec<Detection>,
    pub path: Vec<Point>,
    pub aim: Option<Point>,
}

impl Picture {
    pub fn is_blank(&self) -> bool {
        #[cfg(target_arch = "x86_64")]
        let fast = std::is_x86_feature_detected!("avx2");
        let dark = |y| {
            let row = self.frame.row(y);
            #[cfg(target_arch = "x86_64")]
            if fast && row.len() >= 32 {
                return unsafe { row_dark_avx2(row) };
            }
            row.iter().all(|&channel| channel <= 16)
        };
        let mid = self.frame.h / 2;
        dark(mid) && (0..self.frame.h).all(|y| y == mid || dark(y))
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
fn row_dark_avx2(row: &[u8]) -> bool {
    use std::arch::x86_64::*;
    let limit = _mm256_set1_epi8(16);
    let (chunks, tail) = row.as_chunks::<32>();
    for chunk in chunks {
        let v = wide::bytemuck::cast(*chunk);
        let over = _mm256_subs_epu8(v, limit);
        if _mm256_testz_si256(over, over) == 0 {
            return false;
        }
    }
    tail.iter().all(|&channel| channel <= 16)
}

#[derive(Default)]
struct Encoded {
    full: OnceCell<Arc<[u8]>>,
    preview: OnceCell<Arc<[u8]>>,
}

#[derive(Clone)]
pub(super) struct Preview {
    picture: Option<Arc<Picture>>,
    encoded: Arc<Encoded>,
    compact: bool,
}

impl Preview {
    pub fn new(picture: Picture) -> Self {
        let compact = picture.frame.w > PREVIEW[0] || picture.frame.h > PREVIEW[1];
        Self {
            picture: Some(Arc::new(picture)),
            encoded: Arc::default(),
            compact,
        }
    }

    pub fn matches(&self, new: &Picture) -> bool {
        if Arc::strong_count(&self.encoded) == 1
            && self.encoded.preview.get().is_none()
            && self.encoded.full.get().is_none()
        {
            return false;
        }
        self.picture.as_ref().is_some_and(|p| {
            p.objects == new.objects
                && p.aim == new.aim
                && p.path == new.path
                && p.frame.equals(&new.frame)
        })
    }

    pub fn image(&self, compact: bool) -> Result<Arc<[u8]>> {
        let small = compact && self.compact;
        let slot = if small {
            &self.encoded.preview
        } else {
            &self.encoded.full
        };
        slot.get_or_try_init(|| -> Result<_> {
            let p = self
                .picture
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("No saved frame"))?;
            let frame = render(
                &p.frame,
                &p.objects,
                &p.path,
                p.aim,
                small.then_some(PREVIEW),
            )?;
            frame.jpeg(78)
        })
        .cloned()
    }

    pub fn compress(&mut self) -> Result<()> {
        self.image(true)?;
        self.image(false)?;
        self.picture = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Barrier, thread};

    fn plain(w: usize, h: usize) -> Result<Picture> {
        Ok(Picture {
            frame: Frame::bgr(w, h, vec![139; w * h * 3])?,
            objects: Vec::new(),
            path: Vec::new(),
            aim: None,
        })
    }

    #[test]
    fn concurrent_reads_share_the_jpeg_and_release_inactive_pixels() -> Result<()> {
        let picture = plain(1600, 900)?;
        let pixels = picture.frame.downgrade();
        let mut preview = Preview::new(picture);
        let gate = Barrier::new(4);
        let images = thread::scope(|scope| {
            let jobs: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        gate.wait();
                        preview.image(true)
                    })
                })
                .collect();
            jobs.into_iter()
                .map(|job| job.join().unwrap())
                .collect::<Result<Vec<_>>>()
        })?;
        let small = &images[0];
        assert!(images.iter().all(|p| Arc::ptr_eq(small, p)));
        let thumbnail = Frame::decode(small)?;
        assert_eq!([thumbnail.w, thumbnail.h], PREVIEW);
        let mut copy = plain(1600, 900)?;
        assert!(preview.matches(&copy));
        copy.aim = Some([0.3, 0.6]);
        assert!(!preview.matches(&copy));
        assert!(pixels.matches(&copy.frame));
        preview.compress()?;
        assert!(!pixels.matches(&copy.frame));
        assert!(Arc::ptr_eq(&preview.image(true)?, small));
        let full = Frame::decode(&preview.image(false)?)?;
        assert_eq!([full.w, full.h], [1600, 900]);
        Ok(())
    }

    #[test]
    fn blank_check_preserves_faint_pixels_and_unaligned_tails() -> Result<()> {
        let mut picture = plain(33, 3)?;
        let mut pixels = vec![16; 33 * 3 * 3];
        picture.frame = Frame::bgr(33, 3, pixels.clone())?;
        assert!(picture.is_blank());
        for i in [0, 98, 99, 131, 197, 296] {
            pixels[i] = 17;
            picture.frame = Frame::bgr(33, 3, pixels.clone())?;
            assert!(!picture.is_blank(), "byte {i}");
            pixels[i] = 16;
        }
        Ok(())
    }

    #[test]
    fn small_frames_use_a_single_jpeg() -> Result<()> {
        let preview = Preview::new(plain(320, 180)?);
        assert!(Arc::ptr_eq(&preview.image(true)?, &preview.image(false)?));
        Ok(())
    }
}
