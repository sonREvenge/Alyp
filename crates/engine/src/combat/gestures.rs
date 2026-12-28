use crate::{
    frame::Frame,
    settings::Point,
    strategy::{Decision, Tick, player},
    vision::GAS,
};

#[derive(Default)]
pub(super) struct Gestures {
    last_frame: Option<f64>,
    safe_since: f64,
    next_emote: f64,
    wheel: Option<f64>,
    misses: u8,
}

fn wheel_visible(frame: &Frame) -> bool {
    // The white edges of at least four reaction bubbles must be visible.
    [
        (1387, 324),
        (1517, 324),
        (1647, 324),
        (1322, 431),
        (1452, 431),
    ]
    .into_iter()
    .filter(|&(x, y)| {
        let row = frame.row(y * frame.h / 1080);
        [x - 45, x + 45].into_iter().all(|side| {
            let start = 3 * (side * frame.w / 1920);
            row[start..start + 3].iter().all(|&c| c >= 235)
        })
    })
    .count()
        >= 4
}

impl Gestures {
    pub(super) fn plan(
        &mut self,
        tick: &Tick,
        decision: &Decision,
        busy: bool,
    ) -> (Option<Point>, Option<Point>) {
        let settings = tick.settings;
        if !settings.emotes && !settings.spin_when_safe {
            return (None, None);
        }
        let now = tick.captured_at;
        if self
            .last_frame
            .replace(now)
            .is_none_or(|last| now - last > 1.)
        {
            self.safe_since = now;
            self.next_emote = now + 15.;
            self.misses = 0;
            self.wheel = None;
        }
        let scene = player(tick.objects).zip(tick.terrain);
        let danger = busy
            || decision.holding_ball
            || decision.ability.is_some()
            || decision
                .script_actions
                .as_ref()
                .is_some_and(|actions| !actions.is_empty())
            || tick
                .objects
                .iter()
                .any(|o| matches!(o.label, "enemy" | "enemy_spawnable" | "ball"));
        let Some((actor, mask)) = scene.filter(|_| !danger) else {
            self.safe_since = now;
            self.wheel = None;
            return (None, None);
        };
        let [x, y] = actor.point;
        let col = ((x * mask.w as f64) as usize).min(mask.w - 1);
        let row = ((y * mask.h as f64) as usize).min(mask.h - 1);
        let radius = (mask.h / 10).max(1);
        let mut hidden = false;
        for j in row.saturating_sub(radius)..=(row + radius).min(mask.h - 1) {
            for i in col.saturating_sub(radius)..=(col + radius).min(mask.w - 1) {
                match mask.at(i, j) {
                    GAS => {
                        self.safe_since = now;
                        self.wheel = None;
                        return (None, None);
                    }
                    2 if i.abs_diff(col) <= radius / 2 && j.abs_diff(row) <= radius / 2 => {
                        hidden = true
                    }
                    _ => {}
                }
            }
        }
        let safe = now - self.safe_since;
        if safe < 2. {
            return (None, None);
        }
        let friend = tick.objects.iter().any(|o| {
            o.label == "teammate"
                && ((o.point[0] - x) * tick.frame.ratio()).hypot(o.point[1] - y) < 0.24
        });
        if hidden || !settings.emotes || mask.at(col, row) == 255 {
            self.wheel = None;
        } else if let Some(opened) = self.wheel {
            if now - opened > 1.2 {
                self.wheel = None;
                self.misses += 1;
            } else if now - opened >= 0.12 && wheel_visible(tick.frame) {
                self.wheel = None;
                self.misses = 0;
                return (None, Some([1387. / 1920., 308. / 1080.]));
            }
            return (None, None);
        } else if now >= self.next_emote && self.misses < 3 && !wheel_visible(tick.frame) {
            self.next_emote = now + if friend { 20. } else { 40. };
            self.wheel = Some(now);
            return (None, Some([1777. / 1920., 533. / 1080.]));
        }
        if settings.spin_when_safe
            && decision.direction.is_none()
            && (mask.at(col, row) == 2 || friend && (safe - 2.) % 12. < 1.2)
        {
            let angle = std::f64::consts::TAU * safe / 0.6;
            return (Some([angle.cos(), angle.sin()]), None);
        }
        (None, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        settings::Settings,
        strategy::Mode,
        vision::{Detection, Terrain},
    };

    #[test]
    fn gestures_wait_for_safety_and_a_confirmed_wheel() -> anyhow::Result<()> {
        let mut state = Gestures::default();
        let settings = Settings {
            emotes: true,
            spin_when_safe: true,
            ..Settings::default()
        };
        let frame = Frame::bgr(192, 108, vec![0; 192 * 108 * 3])?;
        let mask = Terrain {
            w: 10,
            h: 10,
            data: vec![0; 100].into(),
        };
        let actor = Detection {
            label: "player",
            point: [0.5, 0.5],
            bounds: [0.; 4],
            score: 1.,
        };
        let objects = [
            actor,
            Detection {
                label: "teammate",
                ..actor
            },
        ];
        let mut tick = Tick {
            frame: &frame,
            objects: &objects,
            terrain: Some(&mask),
            entry: &settings.queue[0],
            settings: &settings,
            now: 0.,
            captured_at: 0.,
            mode: Mode::Auto,
        };
        let idle = Decision::default();
        for n in 0..15 {
            tick.captured_at = n as f64;
            let (spin, tap) = state.plan(&tick, &idle, false);
            assert_eq!(spin.is_some(), n == 2 || n == 3 || n == 14);
            assert!(tap.is_none());
        }
        tick.captured_at = 15.;
        assert!(state.plan(&tick, &idle, false).1.is_some());
        tick.captured_at = 15.2;
        assert_eq!(state.plan(&tick, &idle, false), (None, None));
        let white = Frame::bgr(192, 108, vec![255; 192 * 108 * 3])?;
        tick.frame = &white;
        tick.captured_at = 15.3;
        assert!(state.plan(&tick, &idle, false).1.is_some());
        let enemies = [
            actor,
            Detection {
                label: "enemy",
                ..actor
            },
        ];
        tick.objects = &enemies;
        assert_eq!(state.plan(&tick, &idle, false), (None, None));
        Ok(())
    }
}
