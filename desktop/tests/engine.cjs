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
