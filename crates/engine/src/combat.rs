mod gestures;
mod supers;
use crate::{
    hud,
    settings::{AimMode, Controls, GadgetMode, Point},
    strategy::{Decision, Tick, gadget_aim},
};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};

#[derive(Debug, Default, PartialEq)]
struct Cooldowns {
    support: Option<f64>,
    abilities: [Option<f64>; CHARGED.len()],
}

impl Cooldowns {
    fn slot(ability: &str) -> Option<usize> {
        CHARGED.iter().position(|&(name, _)| name == ability)
    }

    fn until(&self, ability: &str) -> Option<f64> {
        self.abilities[Self::slot(ability)?]
    }

    fn start(&mut self, ability: &str, until: f64) {
        if let Some(slot) = Self::slot(ability) {
            self.abilities[slot] = Some(until);
        }
    }
}

pub trait Touch {
    fn backend(&self) -> &'static str;
    fn supports_hold(&self) -> bool;
    fn movement(&mut self, direction: Option<Point>, origin: Point) -> Result<()>;
    fn tap(&mut self, point: Point, aim: Option<Point>) -> Result<()>;
    fn swipe(&mut self, from: Point, to: Point, ms: u64) -> Result<()>;
    fn hold(&mut self, point: Point, aim: Point) -> Result<bool>;
    fn release(&mut self) -> Result<()>;
    fn reset(&mut self) -> Result<()>;
    fn press(&mut self, point: Point, seconds: f64) -> Result<()>;
}

#[derive(Default)]
pub struct SimulatedTouch {
    pub actions: Vec<Value>,
}

impl Touch for SimulatedTouch {
    fn backend(&self) -> &'static str {
        "simulation"
    }
    fn supports_hold(&self) -> bool {
        true
    }
    fn movement(&mut self, direction: Option<Point>, origin: Point) -> Result<()> {
        if let Some(dir) = direction {
            self.actions.push(json!({"move":dir,"origin":origin}));
        }
        Ok(())
    }
    fn tap(&mut self, point: Point, aim: Option<Point>) -> Result<()> {
        self.actions.push(json!({"tap":point,"aim":aim}));
        Ok(())
    }
    fn swipe(&mut self, from: Point, to: Point, ms: u64) -> Result<()> {
        self.actions.push(json!({"swipe":[from,to],"ms":ms}));
        Ok(())
    }
    fn hold(&mut self, point: Point, aim: Point) -> Result<bool> {
        self.actions.push(json!({"hold":point,"aim":aim}));
        Ok(true)
    }
    fn release(&mut self) -> Result<()> {
        self.actions.push(json!({"release_attack":true}));
        Ok(())
    }
    fn reset(&mut self) -> Result<()> {
        self.actions.push(json!({"cancel_controls":true}));
        Ok(())
    }
    fn press(&mut self, point: Point, seconds: f64) -> Result<()> {
        self.actions.push(if seconds < 0.1 {
            json!({"tap":point,"seconds":seconds})
        } else {
            json!({"hold":point,"seconds":seconds})
        });
        Ok(())
    }
}

pub struct Combat {
    points: Controls,
    supers: supers::Supers,
    gestures: gestures::Gestures,
    cooldowns: Cooldowns,
    last_action: f64,
    last_attack: f64,
    held: Option<(f64, f64)>,
    pub direction: Option<Point>,
}

const CHARGED: [(&str, [i32; 2]); 3] = [
    ("hypercharge", [130, 168]),
    ("super", [17, 35]),
    ("gadget", [39, 90]),
];

fn drag_end(start: Point, aim: Point, ratio: f64) -> Option<Point> {
    let delta = [aim[0] * 0.09 / ratio, aim[1] * 0.09];
    let mut scale = 1_f64;
    for (p, v) in start.into_iter().zip(delta) {
        if v > 0. {
            scale = scale.min((1. - p) / v);
        }
        if v < 0. {
            scale = scale.min(-p / v);
        }
    }
    let end: Point = std::array::from_fn(|i| (start[i] + scale * delta[i]).clamp(0., 1.));
    (((end[0] - start[0]) * ratio).hypot(end[1] - start[1]) >= 0.012).then_some(end)
}

fn charge_direction(tick: &Tick, decision: &Decision, aim: Point) -> Point {
    if tick.settings.aim_mode == AimMode::Autoaim && decision.target_label != Some("teammate") {
        [0.; 2]
    } else {
        aim
    }
}

fn use_autoaim(tick: &Tick, decision: &Decision, scripted_aim: bool) -> bool {
    if decision.target_label == Some("teammate") {
        return false;
    }
    match tick.settings.aim_mode {
        AimMode::Manual => false,
        AimMode::Autoaim => true,
        AimMode::Auto => {
            // A tap lets the game pick its own target. Keep precise shots directional.
            !scripted_aim
                && !tick.entry.lob
                && !tick.entry.is_thunder_frogs()
                && tick.entry.hold_seconds == 0.
                && decision.target_label == Some("enemy")
                && decision
                    .attack_offset
                    .is_some_and(|[x, y]| x.hypot(y) <= (tick.entry.reach * 0.45).min(0.18))
                && tick
                    .objects
                    .iter()
                    .filter(|o| matches!(o.label, "enemy" | "enemy_spawnable" | "box"))
                    .count()
                    == 1
        }
    }
}

fn throw_end(
    start: Point,
    d: &Decision,
    t: &Tick,
    script_aim: Option<(Point, f64)>,
) -> Option<Point> {
    let range = t.entry.reach;
    let offset = if let Some((dir, length)) = script_aim {
        let distance = if length > 1. { length / 1080. } else { range };
        dir.map(|v| v * distance)
    } else {
        d.attack_offset?
    };
    let distance = offset[0].hypot(offset[1]);
    if !distance.is_finite() || distance <= 1e-5 {
        return None;
    }
    let scale = (distance / range).clamp(0.16, 1.) / distance;
    drag_end(start, offset.map(|v| v * scale), t.frame.ratio())
}

impl Combat {
    pub fn new(points: &Controls) -> Self {
        Self {
            points: points.clone(),
            supers: Default::default(),
            gestures: Default::default(),
            cooldowns: Cooldowns::default(),
            last_action: f64::NEG_INFINITY,
            last_attack: f64::NEG_INFINITY,
            held: None,
            direction: None,
        }
    }

    pub fn active(&self) -> bool {
        self.direction.is_some() || self.held.is_some() || self.supers.active()
    }

    pub fn reset(&mut self, touch: &mut dyn Touch) -> Result<()> {
        self.gestures = Default::default();
        self.supers.reset();
        self.cooldowns.support = None;
        self.held = None;
        self.direction = None;
        touch.reset()
    }

    fn suspend(&mut self, touch: &mut dyn Touch) -> Result<&'static str> {
        self.reset(touch)?;
        Ok("Input suspended")
    }

    fn idle(&self) -> &'static str {
        if self.direction.is_some() {
            "Moving"
        } else {
            "Waiting"
        }
    }

    pub fn apply(
        &mut self,
        touch: &mut dyn Touch,
        decision: &Decision,
        tick: &Tick,
        fresh: impl Fn() -> bool,
    ) -> Result<&'static str> {
        if !fresh() {
            return self.suspend(touch);
        }
        let (spin, tap) =
            self.gestures
                .plan(tick, decision, self.held.is_some() || self.supers.active());
        let direction = decision.direction.or(spin);
        touch.movement(direction, self.points["move"])?;
        self.direction = direction;
        if let Some(point) = tap {
            if !fresh() {
                return self.suspend(touch);
            }
            touch.tap(point, None)?;
            self.last_action = tick.now;
            return Ok(self.idle());
        }
        if !fresh() {
            return self.suspend(touch);
        }
        let now = tick.now;
        let entry = tick.entry;
        let attack = self.points["attack"];
        self.supers.select(&entry.brawler);
        if let Some(actions) = &decision.script_actions {
            self.supers.reset();
            return self.script_actions(touch, decision, tick, actions, fresh);
        }
        if let Some((since, last)) = self.held {
            let Some(aim) = decision
                .aim
                .filter(|_| decision.ability == Some("attack") && now - last <= 0.8)
            else {
                self.reset(touch)?;
                return Ok("Charge cancelled");
            };
            let sent = touch.hold(attack, charge_direction(tick, decision, aim))?;
            if !fresh() {
                return self.suspend(touch);
            }
            if sent {
                self.held = Some((since, now));
            }
            if now - since < entry.hold_seconds {
                return Ok("Charging attack");
            }
            touch.release()?;
            self.held = None;
            self.last_action = now;
            self.last_attack = now;
            return if fresh() {
                Ok("attack")
            } else {
                self.suspend(touch)
            };
        }
        if let Some(status) =
            self.supers
                .follow(touch, self.points["super"], tick, decision.holding_ball)?
        {
            if status == "super" {
                self.last_action = now;
                self.cooldowns.start("super", now + self.supers.delay(2.));
            }
            return if fresh() {
                Ok(status)
            } else {
                self.suspend(touch)
            };
        }
        let elapsed = now - self.last_action;
        let attack_delay = tick.settings.minimum_attack_delay;
        if elapsed <= attack_delay.min(0.28) {
            return Ok(self.idle());
        }
        let supporting =
            decision.target_label == Some("teammate") && decision.ability == Some("attack");
        let mut ability = decision.ability.filter(|key| {
            if *key == "attack" {
                now - self.last_attack > attack_delay
            } else {
                elapsed > 0.28
            }
        });
        if supporting && self.cooldowns.support.is_some_and(|until| until > now) {
            ability = None;
        }
        let mut special = None;
        let mut gadget = None;
        for (key, hues) in CHARGED {
            if elapsed <= 0.28
                || decision.holding_ball
                || !entry.abilities.iter().any(|a| a == key)
                || self.cooldowns.until(key).is_some_and(|until| now < until)
            {
                continue;
            }
            if key != "super"
                && (decision.ability.is_none()
                    || matches!(
                        decision.target_label,
                        Some("box" | "enemy_spawnable" | "teammate")
                    ))
            {
                continue;
            }
            if !hud::charged(tick.frame, self.points[key], hues) {
                continue;
            }
            if key == "super" {
                special = self.supers.aim(tick);
                if special.is_none() {
                    continue;
                }
            }
            if key == "gadget" && !matches!(entry.gadget_mode, GadgetMode::Auto | GadgetMode::Tap) {
                gadget = gadget_aim(tick, decision, None)
                    .and_then(|aim| drag_end(self.points[key], aim, tick.frame.ratio()));
                if gadget.is_none() {
                    continue;
                }
            }
            ability = Some(key);
            break;
        }
        if !fresh() {
            return self.suspend(touch);
        }
        let Some(ability) = ability else {
            return Ok(self.idle());
        };
        if ability == "attack" && entry.hold_seconds > 0. {
            ensure!(
                touch.supports_hold(),
                "Charged attacks require multitouch input. Use automatic or bridge input."
            );
            let aim = decision
                .aim
                .ok_or_else(|| anyhow::anyhow!("Missing charge direction"))?;
            touch.hold(attack, charge_direction(tick, decision, aim))?;
            if !fresh() {
                return self.suspend(touch);
            }
            self.held = Some((now, now));
            return Ok("Charging attack");
        }
        if ability == "super" {
            let Some(aim) = special else {
                return Ok(self.idle());
            };
            if !self.supers.cast(touch, self.points[ability], tick, aim)? {
                return Ok(self.idle());
            }
        } else if ability == "gadget"
            && !matches!(entry.gadget_mode, GadgetMode::Auto | GadgetMode::Tap)
        {
            let Some(end) = gadget else {
                return Ok(self.idle());
            };
            touch.swipe(self.points[ability], end, 72)?;
        } else if ability == "attack" {
            if !self.fire(touch, decision, tick, None)? {
                return Ok(self.idle());
            }
            if supporting {
                self.cooldowns.support = Some(now + 0.48);
            }
        } else if matches!(ability, "pass" | "shoot") {
            touch.tap(attack, decision.aim)?;
        } else {
            touch.tap(self.points[ability], None)?;
        }
        if ability == "attack" {
            self.last_attack = now;
        } else if !matches!(ability, "pass" | "shoot") {
            self.cooldowns.start(
                ability,
                now + if ability == "super" {
                    self.supers.delay(2.)
                } else {
                    2.
                },
            );
        }
        self.last_action = now;
        if fresh() {
            Ok(ability)
        } else {
            self.suspend(touch)
        }
    }

    fn fire(
        &self,
        touch: &mut dyn Touch,
        decision: &Decision,
        tick: &Tick,
        script_aim: Option<(Point, f64)>,
    ) -> Result<bool> {
        let start = self.points["attack"];
        if use_autoaim(tick, decision, script_aim.is_some()) {
            touch.tap(start, None)?;
        } else if tick.entry.is_thunder_frogs() {
            let Some(end) = throw_end(start, decision, tick, script_aim) else {
                return Ok(false);
            };
            touch.swipe(start, end, 72)?;
        } else {
            let aim = script_aim.map(|(dir, _)| dir).or(decision.aim);
            if aim.is_none() && tick.settings.aim_mode == AimMode::Manual {
                return Ok(false);
            }
            touch.tap(start, aim)?;
        }
        Ok(true)
    }

    fn script_actions(
        &mut self,
        touch: &mut dyn Touch,
        decision: &Decision,
        tick: &Tick,
        actions: &[String],
        fresh: impl Fn() -> bool,
    ) -> Result<&'static str> {
        let now = tick.now;
        if decision.holding_ball {
            return if self.held.is_some() {
                self.suspend(touch)
            } else {
                Ok(self.idle())
            };
        }
        let mut result = self.idle();
        for (index, action) in actions.iter().enumerate() {
            let aim = decision.script_aim(index);
            let explicit = aim.map(|(dir, _)| dir);
            if !fresh() {
                return self.suspend(touch);
            }
            match action.as_str() {
                "release" => {
                    if self.held.is_some() {
                        touch.release()?;
                        self.held = None;
                        self.last_attack = now;
                        result = "attack";
                    }
                }
                "hold" => {
                    if self.held.is_none()
                        && now - self.last_attack <= tick.settings.minimum_attack_delay
                    {
                        continue;
                    }
                    ensure!(
                        touch.supports_hold(),
                        "This playstyle needs multitouch for charged attacks."
                    );
                    let aim = if tick.settings.aim_mode == AimMode::Autoaim {
                        [0.; 2]
                    } else if let Some(dir) = explicit.or(decision.aim) {
                        dir
                    } else if tick.settings.aim_mode == AimMode::Manual {
                        continue;
                    } else {
                        decision.direction.unwrap_or([0., -1.])
                    };
                    if touch.hold(self.points["attack"], aim)? {
                        self.held = Some((self.held.map_or(now, |(t, _)| t), now));
                        result = "Charging attack";
                    }
                }
                _ => {
                    let Some(key) = ["attack", "super", "gadget", "hypercharge"]
                        .into_iter()
                        .find(|k| *k == action)
                    else {
                        bail!("Unknown combat action");
                    };
                    if key != "attack"
                        && (!tick.entry.abilities.contains(action)
                            || decision.target_label == Some("enemy_spawnable"))
                    {
                        continue;
                    }
                    if key == "attack"
                        && (self.held.is_some()
                            || now - self.last_attack <= tick.settings.minimum_attack_delay)
                    {
                        continue;
                    }
                    if self.cooldowns.until(key).is_some_and(|until| now < until) {
                        continue;
                    }
                    if key == "super" {
                        let length = aim.map(|(_, length)| length);
                        let Some(dir) = self.supers.scripted(tick, explicit, length) else {
                            continue;
                        };
                        if !fresh() {
                            return self.suspend(touch);
                        }
                        if !self.supers.cast(touch, self.points[key], tick, dir)? {
                            continue;
                        }
                        self.supers.reset();
                        self.cooldowns.start(key, now + self.supers.delay(0.8));
                        result = key;
                        break;
                    }
                    if key == "gadget" && tick.entry.gadget_mode != GadgetMode::Auto {
                        if tick.entry.gadget_mode == GadgetMode::Tap {
                            touch.tap(self.points[key], None)?;
                        } else {
                            let Some(end) =
                                gadget_aim(tick, decision, Some(index)).and_then(|aim| {
                                    drag_end(self.points[key], aim, tick.frame.ratio())
                                })
                            else {
                                continue;
                            };
                            if !fresh() {
                                return self.suspend(touch);
                            }
                            touch.swipe(self.points[key], end, 72)?;
                        }
                        self.cooldowns.start(key, now + 0.8);
                        result = key;
                        break;
                    }
                    if key == "attack" {
                        if !self.fire(touch, decision, tick, aim)? {
                            continue;
                        }
                        self.last_attack = now;
                    } else {
                        touch.tap(self.points[key], explicit)?;
                        self.cooldowns.start(key, now + 0.8);
                    }
                    result = key;
                }
            }
        }
        if fresh() {
            Ok(result)
        } else {
            self.suspend(touch)
        }
    }
}

#[cfg(test)]
mod tests;
