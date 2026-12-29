use super::{Mode, Planner, Scene, Tick, navigation};
use crate::{
    child::{Lines, companion},
    files, hud,
    settings::{CATALOG, MAX_PLAYSTYLE_BYTES, Point, Region, brawler_key},
    vision::{Detection, GAS, Terrain},
};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

const TOO_LARGE: &str = "Playstyles cannot exceed 1 MiB";
const INVALID_HEADER: &str = "The .pyla file must start with a valid JSON object.";
const INVALID_NAME: &str = "The JSON header needs a valid “name” field (1–80 characters).";
const MISSING_SCRIPT: &str = "Start the script on a new line after the JSON header.";

pub fn import(path: &Path) -> Result<Value> {
    ensure!(
        path.extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("pyla")),
        "Choose a .pyla file"
    );
    ensure!(
        path.metadata()?.len() <= MAX_PLAYSTYLE_BYTES as u64,
        TOO_LARGE
    );
    let raw = files::read_limited(path, MAX_PLAYSTYLE_BYTES as u64)?;
    let style = parse_playstyle(&raw)?;
    validate_playstyle(style["code"].as_str().context(MISSING_SCRIPT)?)?;
    Ok(json!({"name":style["name"],"code":style["code"]}))
}

pub fn validate_playstyle(code: &str) -> Result<()> {
    start(code).context("Alyp couldn’t load the playstyle script.")?;
    Ok(())
}

pub fn parse_playstyle(raw: &[u8]) -> Result<Value> {
    ensure!(raw.len() <= MAX_PLAYSTYLE_BYTES, TOO_LARGE);
    let text = std::str::from_utf8(raw).context("Save the playstyle as UTF-8.")?;
    let text = files::strip_bom(text).trim_start();
    // Let the JSON parser find the end of the header, even when it spans lines.
    let mut stream = serde_json::Deserializer::from_str(text).into_iter::<Value>();
    let Some(Ok(value @ Value::Object(_))) = stream.next() else {
        bail!(INVALID_HEADER);
    };
    let name = value["name"].as_str().context(INVALID_NAME)?.trim();
    ensure!(
        !name.is_empty()
            && name.chars().count() <= 80
            && !name
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() && c != ' ')
            && !matches!(name, "__proto__" | "prototype" | "constructor"),
        INVALID_NAME
    );
    let rest = text[stream.byte_offset()..].trim_start_matches([' ', '\t']);
    let code = rest
        .strip_prefix("\r\n")
        .or_else(|| rest.strip_prefix(['\n', '\r']))
        .context(MISSING_SCRIPT)?;
    let code = files::strip_bom(code);
    ensure!(!code.trim().is_empty(), MISSING_SCRIPT);
    Ok(json!({
        "name": name,
        "code": code,
        "author": value["author"],
        "description": value["description"],
        "gamemodes": value["gamemodes"],
    }))
}

fn response(worker: &mut Lines, deadline: Instant) -> Result<Value> {
    let message = worker.recv(deadline.saturating_duration_since(Instant::now()))?;
    if let Some(error) = message["error"].as_str() {
        bail!("{error}");
    }
    Ok(message)
}

fn start(source: &str) -> Result<Lines> {
    ensure!(source.len() <= MAX_PLAYSTYLE_BYTES, TOO_LARGE);
    let mut cmd = companion("alyp-style")?;
    let mut worker = Lines::spawn(&mut cmd, 16 * 1024)?;
    worker.send(source)?;
    ensure!(
        response(&mut worker, Instant::now() + Duration::from_secs(3))? == true,
        "Invalid playstyle"
    );
    Ok(worker)
}

pub(crate) fn check_worker() -> Result<()> {
    start("movement = (0, 0)")?;
    Ok(())
}

#[derive(Serialize)]
struct Geometry {
    walls: Vec<Region>,
    bushes: Vec<Region>,
}

fn rectangles(terrain: &Terrain, ratio: f64, accept: impl Fn(u8) -> bool) -> Vec<Region> {
    let cols = ((40. * ratio).round_ties_even() as usize).clamp(12, 1024);
    let scale = 1080. * ratio / cols as f64;
    let mut boxes: Vec<Region> = Vec::new();
    let mut active = BTreeMap::new();
    for y in 0..40 {
        let mut next = BTreeMap::new();
        let mut x = 0;
        let row = (y * terrain.h / 40) * terrain.w;
        let tile = |x: usize| accept(terrain.data[row + x * terrain.w / cols]);
        while x < cols {
            if !tile(x) {
                x += 1;
                continue;
            }
            let left = x;
            while x < cols && tile(x) {
                x += 1;
            }
            let index = active.get(&(left, x)).copied().unwrap_or_else(|| {
                boxes.push([left as f64 * scale, (y * 27) as f64, x as f64 * scale, 0.]);
                boxes.len() - 1
            });
            boxes[index][3] = ((y + 1) * 27) as f64;
            next.insert((left, x), index);
        }
        active = next;
    }
    boxes
}

fn gas_counts(tick: &Tick, player: &Detection, threshold: f64, radius: f64) -> Value {
    let mut counts = [0usize; 4];
    let mask = tick
        .terrain
        .filter(|m| tick.mode != Mode::Ball && m.data.contains(&GAS));
    if tick.mode.showdown() || mask.is_some() {
        let frame = tick.frame;
        let (w, h) = mask.map_or((frame.w, frame.h), |m| (m.w, m.h));
        let scale = h as f64 / 1080.;
        let [l, _, r, b] = player.bounds;
        let x = ((l + r) * w as f64 * 0.5).round_ties_even() as usize;
        let y = (b * h as f64 - 53. * scale).round_ties_even() as usize;
        let extent = ((0.5 + radius.clamp(0., 10.)) * 106. * scale).round_ties_even() as usize;
        let color = hud::Hsv(30, 57, 90, 114, 221, 235);
        let x0 = x.saturating_sub(extent);
        let x1 = x.saturating_add(extent).min(w);
        for j in y.saturating_sub(extent)..y.saturating_add(extent).min(h) {
            let mut add = |i| {
                counts[(j >= y) as usize] += 1;
                counts[2 + (i >= x) as usize] += 1;
            };
            if let Some(m) = mask {
                let row = m.row(j);
                for (i, &cell) in row.iter().enumerate().take(x1).skip(x0) {
                    if cell == GAS {
                        add(i);
                    }
                }
            } else {
                let row = frame.row(j);
                for i in x0..x1 {
                    if color.matches(&row[i * 3..i * 3 + 3]) {
                        add(i);
                    }
                }
            }
        }
        counts = counts.map(|n| {
            let scaled = (n as f64 / (scale * scale)).round_ties_even();
            if scaled > threshold {
                scaled as usize
            } else {
                0
            }
        });
    }
    json!({"up":counts[0],"down":counts[1],"left":counts[2],"right":counts[3]})
}

fn local_speed(path: &Path, brawler: &str) -> Result<Option<u64>> {
    let bytes = files::read_limited(path, 1 << 20)?;
    let data: Value = serde_json::from_slice(&bytes).context("Invalid local brawler catalog")?;
    let key = brawler_key(brawler);
    let rows = data
        .as_object()
        .context("Expected a brawler catalog object")?;
    let Some((_, row)) = rows.iter().find(|(name, _)| brawler_key(name) == key) else {
        return Ok(None);
    };
    let speed = row["speed"]
        .as_u64()
        .filter(|v| *v > 0 && *v <= 100_000)
        .context("Invalid brawler speed")?;
    Ok(Some(speed))
}

#[derive(serde::Deserialize)]
pub(super) struct Output {
    pub movement: Point,
    pub actions: Vec<String>,
    #[serde(default)]
    pub aims: Vec<Option<Point>>,
}
pub(super) struct Style {
    speed: Option<u64>,
    worker: Lines,
    name: String,
    brawler: String,
    source: String,
    terrain: Option<(f64, Terrain)>,
}

impl Style {
    pub fn new(tick: &Tick, name: &str) -> Result<Self> {
        let source = tick
            .settings
            .pyla_styles
            .get(name)
            .context("Missing playstyle")?;
        let speed = std::env::var_os("ALYP_PYLA_ROSTER")
            .map(|path| local_speed(Path::new(&path), &tick.entry.brawler))
            .transpose()?
            .flatten();
        let worker = start(source)?;
        Ok(Self {
            speed,
            worker,
            name: name.into(),
            brawler: tick.entry.brawler.clone(),
            source: source.clone(),
            terrain: None,
        })
    }
    pub fn matches(&self, tick: &Tick) -> bool {
        tick.entry.brawler == self.brawler
            && tick.entry.style.strip_prefix("pyla:") == Some(self.name.as_str())
            && tick.settings.pyla_styles.get(&self.name) == Some(&self.source)
    }
    pub fn run(
        &mut self,
        tick: &Tick,
        scene: &Scene,
        planner: &mut Planner,
        senses: &super::perception::Perception,
        mode: &str,
    ) -> Result<Output> {
        self.invoke(tick, scene, planner, senses, mode)
            .map_err(|e| anyhow::anyhow!("Playstyle {}: {e}", self.name))
    }
    fn invoke(
        &mut self,
        tick: &Tick,
        scene: &Scene,
        planner: &mut Planner,
        senses: &super::perception::Perception,
        mode: &str,
    ) -> Result<Output> {
        let entry = tick.entry;
        let width = 1080. * scene.ratio;
        let bounds = |d: &Detection| {
            let [l, t, r, b] = d.bounds;
            [l * width, t * 1080., r * width, b * 1080.]
        };
        let terrain = match &self.terrain {
            Some((ratio, mask))
                if *ratio == scene.ratio && Arc::ptr_eq(&mask.data, &scene.mask.data) =>
            {
                None
            }
            _ => Some(Geometry {
                walls: rectangles(scene.mask, scene.ratio, |v| {
                    matches!(v, 1 | 3 | 4 | 5 | 6 | 13)
                }),
                bushes: rectangles(scene.mask, scene.ratio, |v| v == 2),
            }),
        };
        let name = if self.brawler.is_empty() {
            "player".into()
        } else {
            self.brawler.to_lowercase()
        };
        let kind = CATALOG
            .get(&brawler_key(&name))
            .and_then(|v| v["super_type"].as_str())
            .unwrap_or("damage");
        let mut info = json!({
            "safe_range":entry.safe_range()*1080.,
            "attack_range":entry.reach*1080.,"super_range":entry.super_reach*1080.,"hold_attack":entry.hold_seconds,
            "ignore_walls_for_attacks":entry.lob,"ignore_walls_for_supers":entry.super_lob,"super_type":kind
        });
        if let Some(speed) = self.speed {
            info["speed"] = json!(speed);
        }
        info["projectile_speed"] = json!(entry.projectile_speed * 6000.);
        let shots = senses
            .shots
            .iter()
            .filter(|s| s.confirmed())
            .map(|s| {
                json!({
                    "id": s.id,
                    "point": s.pos.map(|v| v * 1080.),
                    "velocity": s.velocity.map(|v| v * 20.),
                    "radius": 0.22,
                    "team": "enemy"
                })
            })
            .collect::<Vec<_>>();
        let enemies = senses
            .enemies
            .iter()
            .map(|s| {
                json!({
                    "id": s.id,
                    "point": s.pos.map(|v| v * 1080.),
                    "motion": s.velocity.map(|v| v * 36.)
                })
            })
            .collect::<Vec<_>>();
        let mode = if mode == "auto" && tick.mode.showdown() {
            "showdown"
        } else {
            mode
        };
        let mut context = json!({
            "style_options": tick.settings.pyla_options.get(&self.name),
            "ground": [
                scene.player.point[0] * width, scene.player.point[1] * 1080.,
                senses.camera[0] * 1080., senses.camera[1] * 1080.
            ],
            "observations": {
                "mode": mode,
                "shots": shots,
                "enemies": enemies,
                "health": senses.health,
                "delay": tick.settings.aim_delay_ms as f64 / 1000.,
                "range": entry.reach * 1080.
            },
            "frame_received_at": tick.captured_at,
            "now": tick.now,
            "width": width,
            "brawler": name,
            "brawlers_info": {(name): info},
            "player_data": bounds(scene.player),
        });
        for label in ["power_cube", "box", "teammate_indicator", "ball"] {
            let mut points = Vec::new();
            if label == "teammate_indicator"
                || label == "ball" && tick.mode == Mode::Ball
                || matches!(label, "power_cube" | "box") && tick.mode.showdown()
            {
                points.extend(
                    scene
                        .objects
                        .iter()
                        .filter(|o| o.label == label)
                        .map(|o| o.point),
                );
                points.sort_by(|&a, &b| scene.distance(a).total_cmp(&scene.distance(b)));
                for [x, y] in &mut points {
                    *x *= width;
                    *y *= 1080.;
                }
            }
            context["objective_points"][label] = json!(points);
        }
        for (key, label) in [
            ("enemy_brawler_data", "enemy"),
            ("teammate_data", "teammate"),
            ("enemy_spawnable_data", "enemy_spawnable"),
            ("teammate_spawnable_data", "teammate_spawnable"),
            ("ignored_spawnable_data", "ignored_spawnable"),
        ] {
            context[key] = Value::Array(
                scene
                    .objects
                    .iter()
                    .filter(|o| o.label == label)
                    .map(|o| json!(bounds(o)))
                    .collect(),
            );
        }
        for (key, hue) in [
            ("super", [17, 35]),
            ("hypercharge", [130, 168]),
            ("gadget", [39, 90]),
        ] {
            context[format!("is_{key}_ready")] = Value::Bool(
                entry.abilities.iter().any(|a| a == key)
                    && hud::charged(tick.frame, tick.settings.controls[key], hue),
            );
        }
        #[derive(Serialize)]
        struct Input<'a> {
            #[serde(flatten)]
            context: Value,
            #[serde(skip_serializing_if = "Option::is_none")]
            terrain: Option<&'a Geometry>,
        }
        self.worker.send(Input {
            context,
            terrain: terrain.as_ref(),
        })?;
        if terrain.is_some() {
            self.terrain = Some((scene.ratio, scene.mask.clone()));
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut cache: Vec<([f64; 2], Value)> = Vec::new();
        loop {
            let reply = response(&mut self.worker, deadline)?;
            if let Some(args) = reply.get("nav") {
                let result =
                    navigation::query(planner, scene, tick, serde_json::from_value(args.clone())?)?;
                self.worker.send(&result)?;
            } else if let Some(gas) = reply.get("gas") {
                let params: [f64; 2] = serde_json::from_value(gas.clone())?;
                if let Some((_, counts)) = cache.iter().find(|(k, _)| *k == params) {
                    self.worker.send(counts)?;
                } else {
                    let counts = gas_counts(tick, scene.player, params[0], params[1]);
                    self.worker.send(&counts)?;
                    if cache.len() < 4 {
                        cache.push((params, counts));
                    }
                }
            } else {
                return Ok(serde_json::from_value(reply)?);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{frame::Frame, settings::Settings, strategy::Strategy};
    use std::fs;

    #[test]
    fn local_catalog_only_returns_the_selected_speed() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("info.json");
        fs::write(
            &file,
            r#"{"test_unit":{"speed":750,"other":"unused"},"broken":{"speed":-1}}"#,
        )?;
        assert_eq!(local_speed(&file, "Test Unit")?, Some(750));
        assert_eq!(local_speed(&file, "absent")?, None);
        assert!(local_speed(&file, "broken").is_err());
        Ok(())
    }

    #[test]
    fn playstyle_headers_allow_blank_lines_and_preserve_the_script() -> Result<()> {
        let code = "\r\n# Keep {braces} and indentation\r\nif True:\r\n    movement = (1, 0)";
        for prefix in ["", "\r\n", "\n \t\n", "\u{feff}\r\n", " \n\u{feff}\t"] {
            for newline in ["\n", "\r\n", "\r"] {
                let raw = format!("{prefix}{{\"name\":\" Demo \"}} \t{newline}{code}");
                let style = parse_playstyle(raw.as_bytes())?;
                assert_eq!(style["name"], "Demo");
                assert_eq!(style["code"], code);
            }
        }
        Ok(())
    }

    #[test]
    fn reads_a_formatted_header_and_a_script_with_its_own_bom() -> Result<()> {
        let header = json!({
            "name": "Équipe",
            "description": "Use \"}\" here",
            "author": "Alex",
            "settings": {"nested": [1, 2]},
            "gamemodes": ["knockout"]
        });
        let raw = format!("\n{header:#}\r\n\u{feff}movement = (0, 0)");
        let style = parse_playstyle(raw.as_bytes())?;
        for field in ["name", "description", "author", "gamemodes"] {
            assert_eq!(style[field], header[field]);
        }
        assert_eq!(style["code"], "movement = (0, 0)");
        Ok(())
    }

    #[test]
    fn rejects_invalid_imports_before_execution() -> Result<()> {
        for source in [
            " \r\n\u{feff}",
            "no header",
            "junk\n{\"name\":\"Demo\"}\nmovement=(0,0)",
            "{\"name\":\"bad\"\nmovement=(0,0)",
            "{\"name\":\"bad\"} junk\nmovement=(0,0)",
            "{\"name\":\"bad\"} movement=(0,0)",
            "{\"name\":\"bad\"}\n",
            "{\"name\":\"bad\"}\n\u{feff}\n\t",
            "{}\nmovement=(0,0)",
            "{\"name\":\"  \"}\nmovement=(0,0)",
            "\r\n{\"name\":\"__proto__\"}\nmovement=(0,0)",
        ] {
            assert!(parse_playstyle(source.as_bytes()).is_err(), "{source:?}");
        }
        assert!(parse_playstyle(b"\xff\xfe").is_err());
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("style.pyla");
        fs::write(&file, vec![b'a'; MAX_PLAYSTYLE_BYTES + 1])?;
        assert_eq!(import(&file).unwrap_err().to_string(), TOO_LARGE);
        Ok(())
    }

    #[test]
    #[ignore = "requires the built alyp-style companion"]
    fn imports_a_full_size_playstyle_with_escaped_characters() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("style.pyla");
        let mut file = String::from("{\"name\":\"Large\"}\nmovement = (0, 0)\n#");
        file.push_str(&"\"".repeat(MAX_PLAYSTYLE_BYTES - file.len()));
        fs::write(&path, &file)?;
        let imported = import(&path)?;
        assert_eq!(imported["code"], file.split_once('\n').unwrap().1);
        Ok(())
    }

    #[test]
    #[ignore = "requires the built alyp-style companion"]
    fn real_worker_keeps_state_and_answers_gas_requests() -> Result<()> {
        let file = tempfile::tempdir()?;
        let path = file.path().join("style.PYLA");
        let body = "assert options.get('example') == 7\n\
                    assert is_safe_landing((1200,540)) and not is_safe_landing((-10,540))\n\
                    assert escape_poison_gas() is None\n\
                    assert move_towards((1200,540))[0] > 0\n\
                    assert find_path((1200,540))[-1] == (1200,540)\n\
                    assert screen_point(world_point((1080,540))) == (1080,540)\n\
                    assert find_power_cubes() == [(960.0,540.0),(480.0,540.0)]\n\
                    assert find_ball() is None and find_boxes() == []\n\
                    assert find_teammate_indicators() == [] and not is_in_bush((960,540))\n\
                    persistent_data['count'] = persistent_data.get('count', 0) + 1\n\
                    movement = (persistent_data['count'], time_now())\n\
                    if is_there_poison_gas(player_data)['left'] == 0: use_super()";
        fs::write(&path, format!("\r\n{{\"name\":\"Demo\"}}\n{body}"))?;
        let imported = import(&path)?;
        assert_eq!(imported["code"], body);
        let mut settings = Settings::parse("[[queue]]\nbrawler='Colt'")?;
        settings.pyla_styles.insert("Demo".into(), body.into());
        settings
            .pyla_options
            .entry("Demo".into())
            .or_default()
            .insert("example".into(), json!(7));
        settings.queue[0].style = "pyla:Demo".into();
        let player = Detection {
            label: "player",
            point: [0.5, 0.5],
            score: 1.,
            bounds: [0.4, 0.35, 0.6, 0.5],
        };
        let objects = [
            player,
            Detection {
                label: "power_cube",
                point: [0.25, 0.5],
                ..player
            },
            Detection {
                label: "power_cube",
                ..player
            },
            Detection {
                label: "ball",
                ..player
            },
        ];
        let field = Terrain {
            w: 256,
            h: 160,
            data: Arc::new(vec![0; 256 * 160]),
        };
        let frame = Frame::bgr(640, 360, vec![0; 640 * 360 * 3])?;
        let tick = Tick {
            frame: &frame,
            objects: &objects,
            terrain: Some(&field),
            entry: &settings.queue[0],
            settings: &settings,
            now: 4.,
            captured_at: 4.,
            mode: Mode::Showdown,
        };
        let mut cloud = field.clone();
        for row in Arc::make_mut(&mut cloud.data).chunks_exact_mut(cloud.w) {
            row[..cloud.w / 2].fill(GAS);
        }
        let danger = gas_counts(
            &Tick {
                terrain: Some(&cloud),
                ..tick
            },
            &objects[0],
            7000.,
            1.5,
        );
        assert!(danger["left"].as_u64().unwrap() > 7000);
        assert_eq!(danger["right"], 0);
        let mut strategy = Strategy::default();
        for n in 1..=4 {
            let action = strategy.decide(&tick)?;
            assert_eq!(action.script_actions.unwrap(), ["super"]);
            let [x, y] = action.direction.unwrap();
            assert!((x / y - n as f64 / 4.).abs() < 1e-10);
        }
        Ok(())
    }

    #[test]
    #[ignore = "requires the built alyp-style companion"]
    fn damage_overrides_script_movement_but_preserves_actions() -> Result<()> {
        let mut settings = Settings::parse("[[queue]]\nbrawler='Colt'")?;
        settings
            .pyla_styles
            .insert("Right".into(), "movement=(1,0)\nuse_super()".into());
        settings.queue[0].style = "pyla:Right".into();
        let objects = [Detection {
            label: "player",
            point: [0.5, 0.5],
            score: 1.,
            bounds: [0.4, 0.35, 0.6, 0.5],
        }];
        let field = Terrain {
            w: 256,
            h: 160,
            data: vec![0; 256 * 160].into(),
        };
        let frame = Frame::bgr(640, 360, vec![0; 640 * 360 * 3])?;
        let tick = Tick {
            frame: &frame,
            objects: &objects,
            terrain: Some(&field),
            entry: &settings.queue[0],
            settings: &settings,
            now: 4.,
            captured_at: 4.,
            mode: Mode::Showdown,
        };
        let mut strategy = Strategy::default();
        assert_eq!(strategy.decide(&tick)?.direction, Some([1., 0.]));
        let mut zone = field.clone();
        for row in Arc::make_mut(&mut zone.data)
            .as_chunks_mut::<256>()
            .0
            .iter_mut()
            .skip(69)
            .take(22)
        {
            row[123..145].fill(12);
        }
        let exit = strategy.decide(&Tick {
            terrain: Some(&zone),
            now: 4.1,
            captured_at: 4.1,
            ..tick
        })?;
        assert_eq!(exit.reason, "Leaving damage zone");
        assert!(exit.direction.unwrap()[0] < 0.);
        assert_eq!(exit.script_actions.unwrap(), ["super"]);
        Ok(())
    }
}
