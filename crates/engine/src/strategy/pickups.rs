use super::{Cell, Grid, Path, Planner, Point, Route, Scene, Tick};
use std::sync::Arc;

fn enabled(tick: &Tick) -> bool {
    tick.mode == super::Mode::TeamShowdown
        && matches!(tick.entry.style.as_str(), "balanced" | "support")
}

fn exposure(grid: &mut Grid, scene: &Scene, enemy: Point, radius: f64) {
    let [cx, cy] = grid.cell(enemy);
    let span = (radius * grid.h as f64).ceil() as usize + 1;
    let limit = radius * radius;
    let quarter_limit = limit * 0.25;
    let y0 = cy.saturating_sub(span);
    let y1 = (cy + span).min(grid.h - 1);
    let x0 = cx.saturating_sub(span);
    let x1 = (cx + span).min(grid.w - 1);
    for y in y0..=y1 {
        let py = (y as f64 + 0.5) / grid.h as f64;
        let dy = py - enemy[1];
        let dy2 = dy * dy;
        if dy2 >= limit {
            continue;
        }
        let row = y * grid.w;
        for x in x0..=x1 {
            let index = row + x;
            let cost = grid.costs[index];
            if cost <= 0. {
                continue;
            }
            let px = (x as f64 + 0.5) / grid.w as f64;
            let dx = (px - enemy[0]) * scene.ratio;
            let d2 = dx * dx + dy2;
            if d2 >= limit || !scene.mask.clear(enemy, [px, py], false) {
                continue;
            }
            if d2 < quarter_limit {
                grid.costs[index] = 0.;
            } else {
                let risk = (3. * (1. - d2 / limit)) as f32;
                grid.costs[index] = cost.max(1.) + risk;
            }
        }
    }
}

pub(super) struct Routes {
    source: Arc<Grid>,
    enemies: Vec<Cell>,
    radius: f64,
    planner: Planner,
}

fn exposed(scene: &Scene, grid: &Grid, path: &[Cell], radius: f64) -> bool {
    let [mut left, mut top] = scene.player.point;
    let [mut right, mut bottom] = [left, top];
    for &cell in path {
        let [x, y] = grid.center(cell);
        left = left.min(x);
        top = top.min(y);
        right = right.max(x);
        bottom = bottom.max(y);
    }
    let margin = radius + 1.5 / grid.h as f64;
    let margin2 = margin * margin;
    let near = radius + 0.075;
    let near2 = near * near;
    scene.objects.iter().any(|o| {
        if o.label != "enemy" {
            return false;
        }
        let [x, y] = o.point;
        let dx = (x - x.clamp(left, right)) * scene.ratio;
        let dy = y - y.clamp(top, bottom);
        if dx * dx + dy * dy < margin2 {
            return true;
        }
        let [ox, oy] = scene.offset(o.point);
        ox * ox + oy * oy < near2
    })
}

impl Routes {
    pub fn find(
        cache: &mut Option<Self>,
        scene: &Scene,
        tick: &Tick,
        planner: &mut Planner,
        origin: Cell,
        mut goals: Vec<Cell>,
    ) -> (Path, Option<Arc<Grid>>) {
        if !enabled(tick) || !scene.objects.iter().any(|o| o.label == "enemy") {
            return (planner.find(origin, Route::Nearest(goals)), None);
        }
        goals.retain(|&p| planner.grid.safe_ground(p));
        if goals.is_empty() {
            return (Path::default(), None);
        }
        let radius = tick.entry.safe_range();
        let enemies = || scene.objects.iter().filter(|o| o.label == "enemy").take(12);
        let base = planner.grid.clone();
        let cells = || enemies().map(|o| base.cell(o.point));
        let routes = if let Some(last) = cache
            && Arc::ptr_eq(&last.source, &base)
            && last.radius == radius
            && last.enemies.iter().copied().eq(cells())
        {
            last
        } else {
            let path = planner.find(origin, Route::Nearest(goals.clone()));
            if path.is_empty() || !exposed(scene, &base, &path, radius) {
                return (path, None);
            }
            let mut field = base.as_ref().clone();
            for enemy in enemies() {
                exposure(&mut field, scene, enemy.point, radius);
            }
            cache.insert(Self {
                source: base.clone(),
                enemies: cells().collect(),
                radius,
                planner: Planner::new(field.into()),
            })
        };
        let planner = &mut routes.planner;
        goals.retain(|&p| planner.grid.safe_ground(p));
        (
            planner.find(origin, Route::Nearest(goals)),
            Some(planner.grid.clone()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vision::{Detection, Terrain};

    #[test]
    fn cover_breaks_exposure_and_overlapping_enemy_lanes_cost_more() {
        let player = Detection {
            point: [0.1, 0.5],
            label: "player",
            bounds: [0.; 4],
            score: 1.,
        };
        let mut cells = vec![0; 1600];
        for row in cells.chunks_mut(40) {
            row[24] = 1;
        }
        let terrain = Terrain {
            w: 40,
            h: 40,
            data: Arc::new(cells),
        };
        let scene = Scene {
            mask: &terrain,
            player: &player,
            objects: &[],
            ratio: 1.,
        };
        let mut grid = Grid {
            w: 40,
            h: 40,
            fastest: 1.,
            costs: vec![1.; 1600],
            clearance: vec![],
        };
        exposure(&mut grid, &scene, [0.5, 0.5], 0.3);
        assert_eq!(grid.cost([20, 20]), 0.);
        assert_eq!(grid.cost([28, 20]), 1.);
        let single = grid.cost([12, 20]);
        assert!(single > 1.);
        exposure(&mut grid, &scene, [0.5, 0.55], 0.3);
        assert!(grid.cost([12, 20]) > single);
        assert_eq!(grid.cost([28, 20]), 1.);
    }
}
