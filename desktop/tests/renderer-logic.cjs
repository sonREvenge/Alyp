const { test } = require("node:test");
const assert = require("node:assert/strict");
const { performanceMode, performanceModes, performanceSettings } = require("../src/performance.js");
const { trophyChange } = require("../src/history-result.js");
const { sessionSnapshot } = require("../src/session-state.js");

test("live actions only refresh the dashboard and recording sizes only refresh logs", () => {
  const status = {
    active: true, phase: "playing", state: "Exploring", queue_revision: "one",
    queue: [{ brawler: "Bull" }], recording: { bytes: 42 },
  };
  const poll = { ...status, queue: undefined };
  const move = { ...poll, state: "Moving" };
  const recording = { ...poll, recording: { bytes: 123 } };
  for (const page of ["session", "debug", "logs", "history", "profile", "settings"]) {
    const snapshot = sessionSnapshot(status, page);
    assert.equal(snapshot, sessionSnapshot(poll, page));
    assert.equal(snapshot !== sessionSnapshot(move, page), page === "session");
    assert.equal(snapshot !== sessionSnapshot(recording, page), page === "logs");
    for (const change of [{ paused: true }, { failed: true }, { queue_revision: "two" },
      { matches: 1 }, { selection: { id: 2 } }, { phase: "waiting-game" }]) {
      assert.notEqual(snapshot, sessionSnapshot({ ...poll, ...change }, page));
    }
  }
});

test("performance presets only modify capture and processing limits", () => {
  const game = {
    provider: "cuda", gpu_fp16: true, player_tag: "#Q2", confidence: 0.8,
    queue: [{ brawler: "Bull", trophies: 1000 }],
  };
  const profile = { ...game, threads: 7, menu_fps: 3, capture_bitrate: 5500000 };
  assert.equal(performanceMode(game), "Balanced");
  assert.equal(performanceMode(profile), "Custom");
  const original = performanceSettings(profile);
  for (const [mode, preset] of Object.entries(performanceModes)) {
    const updated = { ...profile, ...preset };
    assert.equal(performanceMode(updated), mode);
    assert.deepEqual(updated, { ...preset, ...game });
    assert.deepEqual({ ...updated, ...original }, { ...game, ...original });
  }
  assert.equal(performanceModes["Power saver"].low_memory_cpu, true);
  assert.ok(performanceModes["Power saver"].combat_fps < performanceModes.Balanced.combat_fps);
  assert.ok(performanceModes["High FPS"].combat_fps > performanceModes.Balanced.combat_fps);
});

test("confirmed trophies win over estimates and absent data never looks like a draw", () => {
  assert.deepEqual(trophyChange({ before: 991, after: 1002 }, { trophy_delta: -1 }), {
    label: "+11", description: "991 to 1002 trophies", direction: 1,
  });
  assert.equal(trophyChange({ before: 40, after: 40 }).label, "0");
  assert.equal(trophyChange({ before: 2, after: 0 }).label, "-2");
  assert.equal(trophyChange({ before: 42, after: null }, { trophy_delta: 4 }).label, "≈+4");
  assert.equal(trophyChange(undefined, { trophy_delta: -5 }).direction, -1);
  assert.equal(trophyChange({ after: 22 }), null);
  assert.equal(trophyChange(null, { trophy_delta: "7" }), null);
  assert.equal(trophyChange(), null);
});
