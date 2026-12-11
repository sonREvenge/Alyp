const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { once } = require("node:events");
const { Engine } = require("../engine.cjs");

function create(t, script, timeout = 200) {
  const engine = new Engine({
    resolveCommand: () => [process.execPath, ["-e", script]],
    shutdownTimeout: timeout,
  });
  t.after(() => engine.close());
  return engine;
}
const echo = `
const input=require('node:readline').createInterface({input:process.stdin});
input.on('line',line=>{const data=JSON.parse(line);console.log(JSON.stringify({ok:data.value}));});
`;
const sessionService = `
  const finished = {
    active: false, state: "Queue complete", phase: "complete", queue_revision: "one",
    queue: [{ brawler: "Bull" }], preview_cursor: "one:1", image: "last-frame",
  };
  let state = { active: false, state: "Ready" };
  let bots = false;
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const data = JSON.parse(line);
    if (data.cmd === "botStart") bots = true;
    if (data.cmd === "botStop") bots = false;
    if (data.cmd === "start") state = { active: true, state: "Playing" };
    if (data.cmd === "stop" || data.cmd === "finish") state = finished;
    if (data.remote) state = { active: true, state: "Remote" };
    const snapshot = bots || state.active ? null : { serial: "A", status: finished };
    console.log(JSON.stringify({ ok: data.cmd === "completedSession" ? snapshot : state }));
  });
`;
function alive(pid) {
  try {
    process.kill(pid, 0);
    if (
      process.platform === "linux" &&
      readFileSync("/proc/" + pid + "/stat", "utf8")
        .split(") ")[1]
        .startsWith("Z")
    )
      return false;
    return true;
  } catch {
    return false;
  }
}
async function stopped(pid) {
  for (let i = 0; i < 100 && alive(pid); i++) await delay(20);
  assert.equal(alive(pid), false, "worker is still running: " + pid);
}
test("engine preserves reply ordering and closes cooperatively without reopening", async (t) => {
  const engine = create(t, echo);
  const result = await Promise.all(
    Array.from({ length: 10 }, (_, value) => engine.request({ value })),
  );
  assert.deepEqual(
    result,
    Array.from({ length: 10 }, (_, i) => i),
  );
  const pid = engine.child.pid;
  const closing = engine.close();
  assert.equal(engine.close(), closing);
  await closing;
  await stopped(pid);
  await assert.rejects(engine.request({ value: 11 }), /closing/);
});
test("an unserializable request does not poison later replies", async (t) => {
  const engine = create(t, echo);
  const circular = {};
  circular.self = circular;
  await assert.rejects(engine.request(circular));
  assert.equal(engine.child, null);
  assert.equal(await engine.request({ value: "recovered" }), "recovered");
});
test("idle engines release their process and keep the last preview for the same device", async t => {
  const engine = create(t, sessionService);
  engine.idleTimeout = 20;
  await engine.request({ cmd: "start", serial: "A" });
  const pid = engine.child.pid;
  await engine.request({ cmd: "stop" });
  await stopped(pid);
  const state = { cmd: "state", serial: "A" };
  const saved = await engine.request(state);
  assert.notEqual(engine.child.pid, pid);
  assert.equal(saved.phase, "complete");
  assert.equal(saved.queue[0].brawler, "Bull");
  assert.equal(saved.image, undefined);
  const preview = await engine.request({ ...state, preview: true, queue_revision: "one" });
  assert.equal(preview.image, "last-frame");
  assert.equal(preview.queue, undefined);
  assert.equal((await engine.request({ ...state, preview: true, cursor: "one:1" })).image, undefined);
  assert.equal((await engine.request({ ...state, serial: "B" })).state, "Ready");
  assert.equal((await engine.request(state)).state, "Ready");
});
test("an active bot, ongoing session or concurrent start prevents idle shutdown", async t => {
  const engine = create(t, sessionService);
  const start = () => engine.request({ cmd: "start", serial: "A" });
  await start();
  const original = engine.child;
  await engine.releaseIdleSession();
  assert.equal(engine.child, original);
  await engine.request({ cmd: "stop" });
  await Promise.all([engine.releaseIdleSession(), start()]);
  assert.equal(engine.child, original);
  await engine.request({ cmd: "botStart" });
  await engine.request({ cmd: "stop" });
  await engine.releaseIdleSession();
  assert.equal(engine.child, original);
  await engine.request({ cmd: "botStop" });
  await engine.releaseIdleSession();
  await stopped(original.pid);
});
test("a minimized desktop releases a session that ends without another status poll", async t => {
  const engine = create(t, sessionService);
  engine.idleTimeout = 30;
  await engine.request({ cmd: "start", serial: "A" });
  const pid = engine.child.pid;
  await engine.releaseIdleSession();
  assert.equal(engine.child.pid, pid);
  await engine.request({ cmd: "finish" });
  await stopped(pid);
  assert.equal((await engine.request({ cmd: "state", serial: "A" })).state, "Queue complete");
});
test("a remote session supersedes a saved local session", async t => {
  const engine = create(t, sessionService);
  await engine.request({ cmd: "start", serial: "A" });
  await engine.request({ cmd: "stop" });
  await engine.releaseIdleSession();
  const remote = await engine.request({ cmd: "state", serial: "A", remote: true });
  assert.equal(remote.state, "Remote");
  assert.equal(remote.active, true);
  assert.equal(remote.image, undefined);
});
test("provider discovery runs once outside the session and releases its process", async (t) => {
  const engine = create(t, `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const {cmd, value} = JSON.parse(line);
      console.log(JSON.stringify({ok: cmd === "inferenceDevices" ? [process.pid] : value}));
    });
  `);
  assert.equal(await engine.request({ value: 41 }), 41);
  const first = engine.inferenceDevices();
  assert.equal(engine.inferenceDevices(), first);
  const [pid] = await first;
  assert.notEqual(engine.child.pid, pid);
  await stopped(pid);
  assert.deepEqual(await engine.inferenceDevices(), [pid]);
  assert.equal(await engine.request({ value: 42 }), 42);
});
test("closing the engine cancels provider discovery without starting a session", async (t) => {
  const engine = create(t, "setInterval(() => {}, 1000)", 100);
  const request = assert.rejects(engine.inferenceDevices());
  const pid = engine.probe.child.pid;
  assert.equal(engine.child, null);
  await Promise.all([engine.close(), request]);
  await stopped(pid);
  await assert.rejects(engine.inferenceDevices(), /closing/);
});
test("a failed provider query can be retried", async (t) => {
  let attempts = 0;
  const engine = new Engine({
    resolveCommand: () => [process.execPath, ["-e", ++attempts === 1
      ? 'process.stdin.once("data", () => console.log(JSON.stringify({error:"failed query"})))'
      : 'process.stdin.once("data", () => console.log(JSON.stringify({ok:["cpu"]})))']],
  });
  t.after(() => engine.close());
  await assert.rejects(engine.inferenceDevices(), /failed query/);
  assert.deepEqual(await engine.inferenceDevices(), ["cpu"]);
});
test("a shorter close deadline waits for the actual engine exit", async (t) => {
  const engine = create(
    t,
    `process.stdin.resume();console.log(JSON.stringify({ok:process.pid}));setInterval(()=>{},1000);`,
    10000,
  );
  const pid = await engine.request({ ready: true });
  engine.terminate = async (child) => {
    setTimeout(() => child.kill("SIGKILL"), 150);
  };
  const closing = engine.close();
  assert.equal(engine.close({ grace: 50 }), closing);
  await closing;
  assert.equal(engine.child, null);
  assert.equal(alive(pid), false);
});
test(
  "shutdown kills a stalled engine and its child and rejects unfinished work",
  { timeout: 10000 },
  async (t) => {
    const script = `
    const {spawn}=require('node:child_process');
    const worker=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    const input=require('node:readline').createInterface({input:process.stdin});
    input.on('line',line=>{if(JSON.parse(line).ready)console.log(JSON.stringify({ok:{parent:process.pid,worker:worker.pid}}));});
    setInterval(()=>{},1000);
  `;
    const engine = create(t, script, 100);
    const pids = await engine.request({ ready: true });
    const pending = assert.rejects(engine.request({ hang: true }), /closed/);
    const start = Date.now();
    await engine.close();
    await pending;
    assert.ok(Date.now() - start < 4000);
    await stopped(pids.parent);
    await stopped(pids.worker);
  },
);
test("a malformed response stops the engine and rejects every pending request", async (t) => {
  const engine = create(
    t,
    `
    const input=require('node:readline').createInterface({input:process.stdin});
    input.once('line',()=>console.log('not a protocol reply'));
  `,
  );
  const first = assert.rejects(
    engine.request({ value: 1 }),
    /invalid response/,
  );
  const pid = engine.child.pid;
  const second = assert.rejects(
    engine.request({ value: 2 }),
    /invalid response/,
  );
  await Promise.all([first, second]);
  await engine.close();
  await stopped(pid);
});

test("cleanup of a failed engine cannot reject work submitted to its replacement", async (t) => {
  const engine = create(
    t,
    `process.stdin.once('data',()=>console.log('invalid'));setInterval(()=>{},1000);`,
    100,
  );
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const terminate = engine.terminate.bind(engine);
  engine.terminate = async (child) => {
    await terminate(child);
    await barrier;
  };
  const rejected = assert.rejects(
    engine.request({ value: 1 }),
    /invalid response/,
  );
  const closed = once(engine.child, "close");
  await rejected;
  await closed;
  engine.resolveCommand = () => [process.execPath, ["-e", echo]];
  const replacement = engine.request({ value: "new engine" });
  release();
  assert.equal(await replacement, "new engine");
});
test(
  "failed startup and a closed input pipe cannot leave shutdown waiting forever",
  { timeout: 10000 },
  async (t) => {
    const missing = new Engine({
      resolveCommand: () => ["alyp-engine-that-does-not-exist", []],
      shutdownTimeout: 100,
    });
    await assert.rejects(missing.request({ value: 1 }), /ENOENT/);
    await missing.close();
    const engine = create(
      t,
      `process.stdin.destroy();console.log(JSON.stringify({ok:process.pid}));setInterval(()=>{},1000);`,
      100,
    );
    const pid = await engine.request({ ready: true });
    await engine.close();
    await stopped(pid);
  },
);
