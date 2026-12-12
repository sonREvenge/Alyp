const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { once } = require("node:events");
const { createServer } = require("node:net");
const { mkdtemp, copyFile, mkdir, rm, writeFile } = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const launcher = process.env.ALYP_TEST_LAUNCHER || process.env.ALYP_TEST_EXE;
const options = {
  skip: process.platform !== "win32" || !launcher,
  timeout: 10000,
};
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function stopped(pid) {
  for (let i = 0; i < 100 && alive(pid); i++) await delay(20);
  assert.equal(alive(pid), false, "process is still running: " + pid);
}
async function fixture(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "Alyp launcher "));
  let child, pids;
  t.after(async () => {
    try {
      if (child?.pid && alive(child.pid)) child.kill();
      for (const pid of Object.values(pids || {})) {
        if (alive(pid)) process.kill(pid, "SIGKILL");
        await stopped(pid);
      }
      if (child?.pid) await stopped(child.pid);
    } finally {
      await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const executable = path.join(folder, "Alyp.exe");
  await copyFile(launcher, executable);
  await copyFile(process.execPath, path.join(folder, "alyp-engine.exe"));
  child = spawn(
    executable,
    [
      "-e",
      `
    const {spawn}=require('node:child_process');
    const worker=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    console.log(JSON.stringify({parent:process.pid,worker:worker.pid}));
    process.stdin.once('data',()=>process.exit(7));
    setInterval(()=>{},1000);
  `,
    ],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  const lines = readline.createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, "line"),
    once(child, "exit").then(([code]) => {
      throw Error("Launcher exited before starting: " + code);
    }),
  ]);
  pids = JSON.parse(line);
  assert.ok(alive(pids.parent));
  assert.ok(alive(pids.worker));
  return { child, pids };
}

test("packaged engine executes an imported playstyle on a combat frame", { skip: !process.env.ALYP_TEST_EXE }, async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "Alyp playstyle "));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const app = path.dirname(process.env.ALYP_TEST_EXE);
  const engine = process.platform === "darwin"
    ? path.resolve(app, "../Resources/engine/alyp-engine")
    : path.join(app, "alyp-engine.exe");
  const profile = path.join(folder, "profile.toml");
  await writeFile(profile, [
    'provider = "cpu"', "threads = 2", "confidence = 0.3", "[pyla_styles]",
    'Right = "movement = (JOYSTICK_RADIUS, 0)"',
    "[[queue]]", 'brawler = "Colt"', 'style = "pyla:Right"',
  ].join("\n"));
  const image = path.join(__dirname, "fixtures/training-controls.png");
  const { stdout } = await promisify(execFile)(engine, ["replay", image, "--config", profile], {
    cwd: folder, windowsHide: true, timeout: 90000,
  });
  const frame = JSON.parse(stdout);
  assert.equal(frame.decision.reason, "Right");
  assert.deepEqual(frame.simulated_controls[0].move, [1, 0]);
});

test(
  "packaged desktop service replies after an invalid request and exits on EOF",
  { skip: process.platform !== "win32" || !process.env.ALYP_TEST_EXE },
  async (t) => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "Alyp service "));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(path.resolve(process.env.ALYP_TEST_EXE), ["desktop-service"], {
        cwd: folder,
        env: { ...process.env, LOCALAPPDATA: folder },
        windowsHide: true,
        timeout: 75000,
      }, (error, output) => error ? reject(error) : resolve(output));
      child.stdin.on("error", reject);
      child.stdin.end('{"cmd":"unknown"}\n{"cmd":"bots"}\n{"cmd":"inferenceDevices"}\n');
    });
    const replies = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(replies.length, 3);
    assert.equal(typeof replies[0].error, "string");
    assert.deepEqual(replies[1], { ok: {} });
    assert.ok(replies[2].ok.includes("cpu"));
    assert.ok(replies[2].ok.includes("dml") || replies[2].ok.includes("cuda"));
    assert.ok(!replies[2].ok.includes("coreml"));
  },
);

test(
  "portable device discovery uses the bundled ADB on a PC without platform-tools",
  { skip: process.platform !== "win32" || !process.env.ALYP_TEST_EXE, timeout: 30000 },
  async (t) => {
    const launcher = path.resolve(process.env.ALYP_TEST_EXE);
    const folder = await mkdtemp(path.join(os.tmpdir(), "Alyp ADB "));
    let stopAdb;
    t.after(async () => {
      try {
        await stopAdb?.();
      } finally {
        await rm(folder, { recursive: true, force: true, maxRetries: 10 });
      }
    });
    const sdkTools = path.join(folder, "platform-tools");
    await mkdir(sdkTools);
    await writeFile(path.join(sdkTools, "adb.exe"), "invalid executable");
    const portFinder = createServer();
    portFinder.listen(0, "127.0.0.1");
    await once(portFinder, "listening");
    const port = portFinder.address().port;
    await new Promise((resolve) => portFinder.close(resolve));
    const socket = "tcp:localhost:" + port;
    const env = {
      ...process.env, PATH: process.env.SystemRoot + "\\System32",
      ALYP_ADB: "", ANDROID_SDK_ROOT: folder, ANDROID_HOME: folder,
      ADB_SERVER_SOCKET: socket, ANDROID_USER_HOME: folder,
    };
    const bundledAdb = path.join(path.dirname(launcher), "platform-tools", "adb.exe");
    const runAdb = (command) => promisify(execFile)(bundledAdb, ["-L", socket, command], {
      cwd: folder, env, windowsHide: true, timeout: 10000,
    });
    await runAdb("start-server");
    stopAdb = () => runAdb("kill-server");
    const result = await new Promise((resolve, reject) => {
      const child = execFile(launcher, ["desktop-service"], {
        cwd: folder, env, windowsHide: true, timeout: 20000,
      }, (error, output) => error ? reject(error) : resolve(output));
      child.stdin.on("error", reject);
      child.stdin.end('{"cmd":"devices","discover":false}\n');
    });
    const reply = JSON.parse(result.trim());
    assert.ok(reply.ok && typeof reply.ok === "object", JSON.stringify(reply));
  },
);

test(
  "packaged runtime exposes its accelerators and round-trips annotated CPU video",
  { skip: !process.env.ALYP_TEST_EXE || !["win32", "darwin"].includes(process.platform), timeout: 240000 },
  async (t) => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "Alyp replay "));
    t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const config = path.join(folder, "profile.toml");
    const screenshot = path.resolve(__dirname, "fixtures/training-controls.png");
    const video = path.join(folder, "Annotated replay.mp4");
    const run = promisify(execFile);
    const mac = process.platform === "darwin";
    const executable = mac
      ? path.resolve(path.dirname(process.env.ALYP_TEST_EXE), "../Resources/engine/alyp-engine")
      : path.resolve(process.env.ALYP_TEST_EXE);
    const env = mac ? process.env : {
      ...process.env,
      PATH: path.join(process.env.SystemRoot, "System32"),
      PYTHONHOME: "",
      PYTHONPATH: "",
    };
    const invoke = async (command, args = []) => {
      const { stdout } = await run(
        executable, [command, ...args, "--config", config], {
          cwd: folder, env, windowsHide: true, timeout: 75000,
        },
      );
      return JSON.parse(stdout);
    };
    await writeFile(config, 'provider = "cpu"\nthreads = 1\n');
    const info = await invoke("doctor");
    assert.equal(info.version, require("../package.json").version);
    assert.equal(info.provider, "CPUExecutionProvider");
    assert.match(info.opencv, /^4\./);
    assert.equal(info.opencv_threads, 1);
    if (mac) {
      assert.ok(info.providers.includes("CoreMLExecutionProvider"));
    } else {
      assert.ok(info.providers.some((p) => ["CUDAExecutionProvider", "DmlExecutionProvider"].includes(p)));
      await run(executable, ["_probe-cuda", "--cpu"], { cwd: folder, env, windowsHide: true, timeout: 15000 });
    }
    assert.equal(info.terrain_model, "terrain_cpu.onnx");
    const exported = await invoke("replay", [screenshot, "--output", video]);
    assert.ok(exported.objects.some(({ label }) => label === "player"));
    const decoded = await invoke("replay", [video]);
    assert.equal(decoded.frame, 0);
    assert.equal(decoded.provider, "CPUExecutionProvider");
    if (mac) {
      await writeFile(config, 'provider = "coreml"\nthreads = 1\n');
      const replay = await invoke("replay", [screenshot]);
      assert.equal(replay.provider, "CoreMLExecutionProvider");
      assert.ok(replay.objects.some(({ label }) => label === "player"));
    }
  },
);

test(
  "terminating the launcher closes its entire owned process tree",
  options,
  async (t) => {
    const { child, pids } = await fixture(t);
    const closed = once(child, "close");
    child.kill();
    await closed;
    await stopped(pids.parent);
    await stopped(pids.worker);
  },
);

test(
  "normal engine exit preserves its status and closes orphaned descendants",
  options,
  async (t) => {
    const { child, pids } = await fixture(t);
    const closed = once(child, "close");
    child.stdin.end("exit");
    const [code] = await closed;
    assert.equal(code, 7);
    await stopped(pids.parent);
    await stopped(pids.worker);
  },
);
