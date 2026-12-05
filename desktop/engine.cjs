const { spawn, execFile } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

function command(args) {
  if (!process.defaultApp && process.platform === "darwin")
    return [path.join(process.resourcesPath, "engine", "alyp-engine"), args];
  const exe = path.join(
    path.dirname(process.execPath),
    "alyp-engine" + (process.platform === "win32" ? ".exe" : ""),
  );
  if (!process.defaultApp) {
    const launcher = path.join(path.dirname(exe), "Alyp.exe");
    if (process.platform === "win32" && !existsSync(launcher))
      throw Error(
        "Alyp.exe is missing. Check the portable installation and Windows Security history.",
      );
    return [
      process.platform === "win32" && existsSync(launcher) ? launcher : exe,
      args,
    ];
  }
  const local = path.resolve(
    __dirname,
    "../.venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  return [
    process.env.ALYP_PYTHON || (existsSync(local) ? local : "python"),
    ["-m", "alyp", ...args],
  ];
}

class Engine {
  queue = [];
  child = null;
  constructor({ resolveCommand = command, shutdownTimeout = 10000, environment = {} } = {}) {
    this.resolveCommand = resolveCommand;
    this.shutdownTimeout = shutdownTimeout;
    this.environment = environment;
    this.closed = false;
    this.closing = null;
    this.failure = null;
    this.stopping = new WeakMap();
  }
  open() {
    const [exe, args] = this.resolveCommand(["desktop-service"]);
    const child = spawn(exe, args, {
      env: { ...process.env, ...this.environment },
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    this.child = child;
    const fail = (error) => {
      if (this.child !== child) return;
      this.failure = error;
      for (const job of this.queue.splice(0)) job.reject(error);
      this.stopChild(child);
    };
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child !== child || this.failure) return;
      let data;
      try {
        data = JSON.parse(line);
        if (
          !data ||
          typeof data !== "object" ||
          Array.isArray(data) ||
          !(Object.hasOwn(data, "ok") || typeof data.error === "string")
        )
          throw Error();
      } catch {
        fail(Error("The engine returned an invalid response"));
        return;
      }
      const job = this.queue.shift();
      if (!job) return;
      if (typeof data.error === "string") job.reject(Error(data.error));
      else job.resolve(data.ok);
    });
    child.once("error", fail);
    child.once("close", () => {
      if (this.child === child) {
        for (const job of this.queue.splice(0))
          job.reject(this.failure || Error("Session engine closed."));
        this.child = null;
        this.failure = null;
      }
    });
    child.stdin.on("error", fail);
  }
  request(data) {
    if (this.closed) return Promise.reject(Error("The engine is closing"));
    return new Promise((resolve, reject) => {
      const line = JSON.stringify(data) + "\n";
      if (!this.child) this.open();
      if (this.failure) throw this.failure;
      this.queue.push({ resolve, reject });
      this.child.stdin.write(line);
    });
  }
  close({ grace = this.shutdownTimeout } = {}) {
    this.closed = true;
    if (!this.closing) {
      this.closing = this.child
        ? this.stopChild(this.child, grace)
        : Promise.resolve();
    } else if (this.child) {
      this.stopping.get(this.child)?.shorten(grace);
    }
    return this.closing;
  }
  stopChild(child, grace = this.shutdownTimeout) {
    const previous = this.stopping.get(child);
    if (previous) {
      previous.shorten(grace);
      return previous.stopped;
    }
    let timer, forcedDeadline, resolve;
    let deadline = Infinity;
    let forced = false;
    const stopped = new Promise((finish) => (resolve = finish));
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(forcedDeadline);
      child.removeListener("close", finish);
      resolve();
    };
    const force = () => {
      forced = true;
      forcedDeadline = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.unref();
        if (this.child === child)
          for (const job of this.queue.splice(0))
            job.reject(Error("Session engine closed."));
        finish();
      }, 3000);
      this.terminate(child).catch(() => {});
    };
    const shorten = (timeout) => {
      const next = performance.now() + timeout;
      if (forced || next >= deadline) return;
      deadline = next;
      clearTimeout(timer);
      timer = setTimeout(force, timeout);
    };
    this.stopping.set(child, { stopped, shorten });
    child.once("close", finish);
    shorten(grace);
    child.stdin.end();
    return stopped;
  }
  async terminate(child) {
    if (process.platform === "win32" && child.pid && child.exitCode === null) {
      const program = path.join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "taskkill.exe",
      );
      await new Promise((resolve) =>
        execFile(
          program,
          ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, timeout: 2000 },
          () => {
            if (child.exitCode === null) child.kill("SIGKILL");
            resolve();
          },
        ),
      );
    } else if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    } else if (child.exitCode === null) child.kill("SIGKILL");
  }
}
module.exports = { Engine };
