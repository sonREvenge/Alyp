const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { copyFile, link, mkdir, mkdtemp, readdir, rename, writeFile, rm } = require("node:fs/promises");
const { DatabaseSync } = require("node:sqlite");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const path = require("node:path");
const os = require("node:os");
const { _electron } = require("playwright-core");
const { parse } = require("smol-toml");

async function fixture(t, displayName = "Alex") {
  const root = path.resolve(__dirname, "..");
  const folder = await mkdtemp(path.join(os.tmpdir(), "alyp-lifecycle-"));
  await writeFile(
    path.join(folder, "workspace.json"),
    JSON.stringify({ fileDirectory: folder, displayName }),
  );
  const apps = new Set();
  const env = {
    ...process.env,
    LOCALAPPDATA: folder,
    APPDATA: folder,
    XDG_DATA_HOME: folder,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  t.after(async () => {
    for (const app of apps) await app.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return {
    folder,
    async launch({ welcome = false, portableExe, portableStorage = false } = {}) {
      const bundled = portableExe || process.env.ALYP_TEST_EXE;
      const app = await _electron.launch({
        executablePath: bundled || require("electron"),
        args: [
          ...(bundled ? ["desktop"] : [root, "desktop"]),
          ...(portableStorage ? [] : ["--user-data-dir=" + folder]),
        ],
        env,
      });
      apps.add(app);
      app.process().once("exit", () => apps.delete(app));
      const page = await app.firstWindow();
      await page
        .getByRole("heading", {
          name: welcome
            ? "Welcome to Alyp"
            : /^(Hey|Good morning|Good afternoon|Good evening), /,
        })
        .waitFor();
      await page.evaluate(() => window.alyp.request("init"));
      return { app, page };
    },
  };
}
async function close(app) {
  const child = app.process();
  const exited = once(child, "exit", { signal: AbortSignal.timeout(10000) });
  const requested = app
    .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    .catch((error) => {
      if (!/Target.*closed/i.test(error.message)) throw error;
    });
  const [code, signal] = await Promise.race([
    exited,
    requested.then(() => exited),
  ]);
  assert.equal(signal, null);
  assert.equal(code, 0);
}
function stored(folder) {
  const db = new DatabaseSync(path.join(folder, "workspace.sqlite3"));
  try {
    db.exec("PRAGMA busy_timeout=2000");
    return db.prepare("SELECT value FROM workspace WHERE key='profile'").get()
      ?.value;
  } finally {
    db.close();
  }
}
async function waitStored(folder, pattern) {
  for (let i = 0; i < 100; i++) {
    if (pattern.test(stored(folder) || "")) return;
    await delay(20);
  }
  assert.match(stored(folder), pattern);
}

test("the sidebar opens a newer stable release in the browser", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  const check = () => page.evaluate(() => window.alyp.request("checkRelease"));
  await check();
  await app.evaluate(({ app, net, shell }) => {
    let offset = 0;
    const clock = Date.now;
    Date.now = () => clock() + offset;
    globalThis.offerRelease = (tag) => {
      offset += 2 * 60 * 60 * 1000;
      net.fetch = async () => Response.json({ tag_name: tag, draft: false, prerelease: false });
    };
    globalThis.offerRelease(app.getVersion());
    shell.openExternal = async (url) => { globalThis.openedRelease = url; };
  });
  await page.reload();
  assert.equal(await check(), null);
  const notice = page.getByRole("button", { name: /Update available/ });
  assert.equal(await notice.count(), 0);
  await app.evaluate(() => globalThis.offerRelease("v9.10.0"));
  await page.reload();
  await notice.waitFor();
  const settings = await page.getByRole("button", { name: "Settings", exact: true }).boundingBox();
  const update = await notice.boundingBox();
  assert.ok(settings.x + settings.width <= update.x);
  await notice.focus();
  await notice.press("Enter");
  assert.equal(await app.evaluate(() => globalThis.openedRelease), "https://github.com/sonREvenge/Alyp/releases/tag/v9.10.0");
});

test("workspace motion responds to hover, keyboard and reduced motion", async (t) => {
  const { page } = await (await fixture(t)).launch();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  await settings.hover();
  const navIcon = settings.locator("svg");
  assert.ok(await navIcon.evaluate(async (icon) => {
    await Promise.allSettled(icon.getAnimations().map((animation) => animation.finished));
    return getComputedStyle(icon).translate === "2px";
  }));

  const gameMode = page.getByRole("combobox", { name: "Game mode", exact: true });
  await gameMode.press("Enter");
  const menu = page.locator('[data-slot="select-popup"]');
  await menu.waitFor();
  await page.waitForFunction(() => {
    const popup = document.querySelector('[data-slot="select-popup"]');
    return popup && parseFloat(getComputedStyle(popup).transitionDuration) > 0;
  });
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.ok(await gameMode.evaluate((button) => button === document.activeElement));

  await settings.click();
  await page.getByRole("button", { name: "Device & performance" }).click();
  const region = page.getByRole("group", { name: "Trophy counter region" });
  for (const bound of ["Left", "Top", "Right", "Bottom"]) {
    assert.ok(await region.getByLabel(bound + " (%)").isVisible());
  }
  const disclosure = page.getByRole("button", { name: "Advanced performance" });
  const id = await disclosure.getAttribute("aria-controls");
  const content = page.locator(`[id="${id}"]`);
  const threads = content.getByLabel("CPU inference threads");
  assert.ok(await content.evaluate((panel) => panel.inert));
  assert.equal(await threads.isVisible(), false);
  await disclosure.press("Space");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
  assert.ok(await content.evaluate((panel) => getComputedStyle(panel).transitionProperty.includes("height")));
  await threads.waitFor();
  await page.keyboard.press("Tab");
  assert.ok(await content.evaluate((panel) => panel.contains(document.activeElement)));

  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await navIcon.evaluate((icon) => getComputedStyle(icon).transitionDuration), "0s");
  await disclosure.press("Space");
  assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
  assert.equal(await content.evaluate((panel) => panel.offsetHeight), 0);
  await page.keyboard.press("Tab");
  assert.equal(await content.evaluate((panel) => panel.contains(document.activeElement)), false);
});

test("first-run controls lead to the device picker and keep empty views actionable", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    BrowserWindow.getAllWindows()[0].setSize(780, 600);
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", (event, cmd, args) =>
      cmd === "devices" ? {} : dispatch(event, cmd, args));
  });
  const button = name => page.getByRole("button", { name, exact: true });
  await page.reload();
  await page.getByText("Current in-game brawler", { exact: true }).waitFor();
  await button("History").click();
  await page.getByText("No matches recorded.", { exact: true }).waitFor();
  assert.equal(await button("Export all matches").count(), 0);
  assert.equal(await button("Import Pyla history").isEnabled(), true);
  await button("Logs").click();
  await page.getByText("No session events recorded.", { exact: true }).waitFor();
  assert.equal(await button("Follow latest").count(), 0);
  await button("Debug").click();
  await button("Open dashboard").click();
  await page.getByRole("region", { name: "Dashboard controls" }).waitFor();
  await button("Settings").click();
  await button("Integrations").click();
  await button("Select Android device").click();
  await page.getByRole("option", { name: "Add by address" }).waitFor();
  assert.equal((await page.getByRole("listbox").innerText()).trim(), "Add by address");
  await page.keyboard.press("Escape");
  await button("Playstyles").click();
  await page.getByRole("combobox", { name: "Priority 1", exact: true }).click();
  await page.getByRole("option", { name: "Hold position" }).click();
  assert.equal(await page.getByRole("combobox", { name: /skipped after Hold position/ }).count(), 4);
  await button("Brawlers").click();
  await button("Select Bull").click();
  const catalog = await page.getByRole("region", { name: "Brawler catalog" }).boundingBox();
  const editor = await page.getByRole("region", { name: "Selected brawler" }).boundingBox();
  assert.ok(editor.x >= catalog.x + catalog.width);
});

test("saving a profile persists it and retries a failed bot update", async (t) => {
  const workspace = await fixture(t);
  const { app, page } = await workspace.launch();
  await app.evaluate(({ app }) => {
    const path = process.getBuiltinModule("path");
    const load = process.getBuiltinModule("module").createRequire(path.join(app.getAppPath(), "main.cjs"));
    const { Engine } = load("./engine.cjs");
    const request = Engine.prototype.request;
    globalThis.botProfiles = [];
    Engine.prototype.request = function(data) {
      if (data.cmd === "botStart" || data.cmd === "botProfile") {
        globalThis.botProfiles.push([data.cmd, data.profile]);
        if (globalThis.botProfiles.length === 2) return Promise.reject(Error("Bot update interrupted"));
        return Promise.resolve(data.cmd === "botStart" ? { telegram: "Connected" } : true);
      }
      return request.call(this, data);
    };
  });
  const first = '[[queue]]\nbrawler="Bull"';
  const next = '[[queue]]\nbrawler="Colt"\ntrophies=1000';
  await page.evaluate(async (first) => {
    const request = window.alyp.request;
    await request("bots");
    await request("remember", { name: "Team", profile: first });
    await request("botStart", { platform: "telegram", serial: "fixture-device", profile: first,
      config: { token: "1:fixture", owner: "1" } });
    window.botSyncWarning = new Promise((resolve) => {
      const unsubscribe = window.alyp.onWorkspaceError((message) => {
        unsubscribe();
        resolve(message);
      });
    });
  }, first);
  const save = () => page.evaluate((profile) => window.alyp.request("saveProfile", { name: "Team", profile }), next);
  await save();
  assert.equal(stored(workspace.folder), next);
  assert.match(await page.evaluate(() => window.botSyncWarning), /bot could not update its queue/i);
  await page.getByText("The bot could not update its queue. Save the profile to retry.", { exact: true }).waitFor();
  await page.evaluate((profile) => window.alyp.request("remember", { name: "Team", profile }), next);
  await save();
  assert.deepEqual(await app.evaluate(() => globalThis.botProfiles), [
    ["botStart", first], ["botProfile", next], ["botProfile", next],
  ]);
});

test("integration settings can be read again after a temporary workspace failure", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  await page.evaluate(() => window.alyp.request("saveIntegrationSetting", {
    platform: "discord", field: "guild", value: "234567",
  }));
  await app.evaluate(({ ipcMain }) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    let failed = false;
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", (event, command, args) => {
      if (command === "integrationSettings" && !failed) {
        failed = true;
        throw Error("Workspace temporarily unavailable.");
      }
      return dispatch(event, command, args);
    });
  });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Integrations", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Workspace temporarily unavailable" }).waitFor();
  assert.equal(await page.getByLabel("Bot token", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const guild = page.getByLabel("Server ID");
  await guild.waitFor();
  assert.equal(await guild.inputValue(), "234567");
  assert.equal(await page.getByRole("button", { name: "Retry", exact: true }).count(), 0);
});

test("integrations show the connected bot's device after the Dashboard selection changes", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  await app.evaluate(({ ipcMain }) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", async (event, command, args) => {
      if (command === "devices") return { "127.0.0.1:5555": "device" };
      if (command === "bots") return globalThis.telegramState ?? { telegram: "Connected", telegramDevice: "127.0.0.1:5556" };
      if (command === "botStop") {
        globalThis.stopArgs = args;
        return globalThis.telegramState = {};
      }
      if (command === "botStart") {
        globalThis.startArgs = args;
        await new Promise(resolve => { globalThis.finishConnect = resolve; });
        return globalThis.telegramState = { telegram: "Connected", telegramDevice: args.serial };
      }
      const result = await dispatch(event, command, args);
      return command === "init" ? { ...result, device: "127.0.0.1:5555" } : result;
    });
  });
  await page.reload();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Integrations", exact: true }).click();
  await page.getByText("Reconnect this bot to use 127.0.0.1:5555.", { exact: false }).waitFor();
  await page.getByText("127.0.0.1:5556", { exact: true }).waitFor();
  const form = page.locator("form").filter({ has: page.getByRole("heading", { name: "Telegram" }) });
  await form.getByRole("button", { name: "Disconnect" }).click();
  assert.deepEqual(await app.evaluate(() => globalThis.stopArgs), { platform: "telegram" });
  const owner = form.getByLabel("Authorized user ID");
  await owner.fill("12");
  await form.getByLabel("Bot token", { exact: true }).fill("1:local");
  await form.getByRole("button", { name: "Connect", exact: true }).click();
  assert.ok(await owner.isDisabled());
  assert.ok(await form.getByRole("checkbox").first().isDisabled());
  const config = await app.evaluate(() => {
    globalThis.finishConnect();
    return globalThis.startArgs.config;
  });
  assert.equal(config.owner, "12");
  assert.equal(config.token, "1:local");
  await form.getByRole("button", { name: "Disconnect" }).waitFor();
  assert.equal(await form.getByLabel("Bot token", { exact: true }).inputValue(), "");
});

test("roster overrides survive a new default, queue replacement and restart", async (t) => {
  const context = await fixture(t);
  const roster = [
    { name: "Bull", trophies: 700 }, { name: "Jessie", trophies: 100 },
    ...["Shelly", "Colt", "Nita", "Penny", "Piper", "Mortis", "Max", "Bibi", "Brock", "Bo", "R-T"]
      .map(name => ({ name, trophies: 1250 })),
  ];
  const profile = 'player_tag = "QQQ"\n[[queue]]\nbrawler = "Jessie"\nwins = 3';
  await writeFile(path.join(context.folder, "workspace.json"), JSON.stringify({ displayName: "Alex", profile }));
  let { app, page } = await context.launch();
  await app.evaluate(({ net }, rows) => {
    net.fetch = async () => Response.json({ tag: "#QQQ", brawlers: rows });
    globalThis.fetch = net.fetch;
  }, roster);
  const button = name => page.getByRole("button", { name, exact: true });
  const forBull = () => page.getByRole("combobox", { name: "Playstyle for Bull", exact: true });
  const chooseDefault = async name => {
    const row = page.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
    await row.getByRole("button", { name: "Set as default" }).click();
  };
  await button("Playstyles").click();
  await button("Load roster").click();
  await page.getByLabel("Brawl Stars API key").fill("fixture");
  await button("Load roster").click();
  await button("Next brawlers").click();
  assert.ok(await button("Next brawlers").isDisabled());
  const search = page.getByRole("searchbox", { name: "Search owned brawlers" });
  await search.fill("rt");
  await page.getByRole("combobox", { name: "Playstyle for R-T" }).waitFor();
  await search.fill("");
  await forBull().click();
  await page.getByRole("option", { name: "Balanced", exact: true }).click();
  await chooseDefault("Support");
  assert.equal(await forBull().innerText(), "Balanced");
  await forBull().click();
  await page.getByRole("option", { name: "Survival", exact: true }).click();
  assert.equal(await forBull().innerText(), "Survival");
  assert.equal(await page.getByRole("combobox", { name: "Playstyle for Jessie" }).innerText(), "Default (Support)");
  await button("Push all to").click();
  await page.getByLabel("Trophy target per brawler").fill("1000");
  await button("Replace current queue").click();
  await close(app);
  const saved = parse(stored(context.folder));
  assert.deepEqual(saved.queue.map(row => row.brawler), ["Bull", "Jessie"]);
  assert.equal(saved.brawler_playstyles.bull, "survive");
  assert.equal(saved.default_playstyle, "support");
  ({ app, page } = await context.launch());
  await button("Playstyles").click();
  assert.equal(await forBull().innerText(), "Survival");
  await forBull().click();
  await page.getByRole("option", { name: "Default (Support)", exact: true }).click();
  await chooseDefault("Custom");
  assert.equal(await forBull().innerText(), "Default (Custom)");
});

test("imported playstyles stay usable after the original file is removed", async (t) => {
  const context = await fixture(t);
  const file = path.join(context.folder, "movement.pyla");
  await writeFile(file, '{"name":"Right flank"}\nmovement = (JOYSTICK_RADIUS, 0)\n');
  let { app, page } = await context.launch();
  await page.getByRole("button", { name: "Playstyles", exact: true }).click();
  await page.getByRole("button", { name: "Import .pyla" }).click();
  const dialog = page.getByRole("dialog", { name: "Import playstyle" });
  await dialog.locator('[role="listbox"][aria-busy="false"]').waitFor();
  await dialog.getByLabel("File name", { exact: true }).fill(file);
  await dialog.getByRole("button", { name: "Open", exact: true }).click();
  const card = () => page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Right flank" }) });
  async function checkActions() {
    const actions = card().getByRole("button");
    const apply = await actions.first().boundingBox();
    const remove = await card().getByRole("button", { name: "Remove" }).boundingBox();
    const bounds = await card().boundingBox();
    assert.ok(apply && remove && bounds);
    assert.ok(remove.x >= apply.x + apply.width + 7.5 || remove.y >= apply.y + apply.height + 7.5);
    assert.ok(remove.x + remove.width <= bounds.x + bounds.width && remove.y + remove.height <= bounds.y + bounds.height);
  }
  await checkActions();
  await card().evaluate(el => { el.style.width = "180px"; });
  await checkActions();
  await card().getByRole("button", { name: "Set as default" }).click();
  await card().getByRole("button", { name: "Default playstyle" }).waitFor();
  await checkActions();
  await rm(file);
  await close(app);
  ({ app, page } = await context.launch());
  await page.getByRole("button", { name: "Playstyles", exact: true }).click();
  await card().getByRole("button", { name: "Default playstyle" }).waitFor();
  assert.ok(await card().getByRole("button", { name: "Remove" }).isDisabled());
});

test("device picker follows Android authorization for the remembered device", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  await app.evaluate(({ ipcMain }) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", async (event, command, args) => {
      if (command === "devices") {
        if (globalThis.fixtureScanFailed) throw new Error("ADB device discovery timed out");
        return { phone: globalThis.fixtureAuthorized ? "device" : "unauthorized" };
      }
      if (command === "connect") throw new Error("Address unreachable");
      const result = await dispatch(event, command, args);
      return command === "init" ? { ...result, device: "phone" } : result;
    });
  });
  await page.reload();
  const picker = page.getByRole("combobox", { name: "Select Android device" });
  const start = page.getByRole("button", { name: "Start", exact: true });
  await picker.filter({ hasText: /^phone$/ }).waitFor();
  await page.getByText(/Approve USB debugging on the device/).waitFor();
  assert.ok(await start.isDisabled());
  await picker.click();
  const phone = page.getByRole("option", { name: /phone/ });
  await phone.waitFor();
  assert.ok(await phone.isDisabled());
  await app.evaluate(() => { globalThis.fixtureAuthorized = true; });
  await phone.click();
  assert.ok(await start.isEnabled());
  await app.evaluate(() => { globalThis.fixtureScanFailed = true; });
  await picker.click();
  await page.getByRole("alert").filter({ hasText: "ADB device discovery timed out" }).waitFor();
  assert.equal(await phone.count(), 0);
  await page.keyboard.press("Escape");
  await page.getByText("Couldn’t check Android devices.", { exact: true }).waitFor();
  assert.ok(await start.isDisabled());
  await app.evaluate(() => { globalThis.fixtureScanFailed = false; });
  await page.getByRole("button", { name: "Refresh devices", exact: true }).click();
  await page.getByText("Couldn’t check Android devices.", { exact: true }).waitFor({ state: "detached" });
  assert.ok(await start.isEnabled());
  await picker.click();
  await page.getByRole("option", { name: "Add by address" }).click();
  const dialog = page.getByRole("dialog", { name: "Connect by address" });
  const address = dialog.getByRole("textbox", { name: "ADB address" });
  for (const [invalid, hint] of [
    ["localhost", "Enter a host and port"],
    ["127.0.0.1:65536", "Enter a port between"],
    ["[::1]:0", "Enter a port between"],
  ]) {
    await address.fill(invalid);
    await address.press("Enter");
    await dialog.getByRole("alert").filter({ hasText: hint }).waitFor();
    assert.equal(await address.getAttribute("aria-invalid"), "true");
    assert.equal(await address.evaluate(field => field === document.activeElement), true);
  }
  await address.fill("localhost:5555");
  assert.equal(await dialog.getByRole("alert").count(), 0);
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await dialog.getByRole("alert").filter({ hasText: "Address unreachable" }).waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await start.isEnabled());
});

test("the dashboard discovers a newly started emulator and notices when it stops", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  await page.clock.install();
  await app.evaluate(({ ipcMain }) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    globalThis.scans = [];
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", (event, command, args) => {
      if (command === "devices") {
        globalThis.scans.push(args.discover);
        return globalThis.emulatorRunning ? { "127.0.0.1:5555": "device" } : {};
      }
      if (command === "state") return { active: false, phase: "ready", state: "Ready" };
      return dispatch(event, command, args);
    });
  });
  await page.reload();
  const start = page.getByRole("button", { name: "Start", exact: true });
  const picker = page.getByRole("combobox", { name: "Select Android device" });
  await page.getByText("No Android device connected.", { exact: true }).waitFor();
  assert.ok(await start.isDisabled());
  await app.evaluate(() => { globalThis.emulatorRunning = true; });
  await page.clock.fastForward(5500);
  await picker.filter({ hasText: "127.0.0.1:5555" }).waitFor();
  assert.ok(await start.isEnabled());
  const connectedPosition = await start.boundingBox();
  await app.evaluate(() => { globalThis.emulatorRunning = false; });
  await page.clock.fastForward(12500);
  await page.getByText("Reconnect the selected device or choose another.", { exact: true }).waitFor();
  assert.equal(await picker.textContent(), "Select device");
  assert.ok(await start.isDisabled());
  assert.deepEqual(await start.boundingBox(), connectedPosition);
  assert.deepEqual((await app.evaluate(() => globalThis.scans)).slice(-2), [true, false]);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const scans = await app.evaluate(() => globalThis.scans.length);
  await page.clock.fastForward(20000);
  assert.equal(await app.evaluate(() => globalThis.scans.length), scans);
});

test("an idle dashboard slows polling and picks up a remotely started session", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  await app.evaluate(({ ipcMain }) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    globalThis.pollTimes = [];
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", async (event, command, args) => {
      if (command === "devices") return { phone: "device" };
      if (command === "state") {
        globalThis.pollTimes.push(performance.now());
        const active = globalThis.pollTimes.length >= 4;
        return { active, phase: active ? "playing" : "ready", state: active ? "Moving and firing" : "Ready", frame_age_ms: globalThis.pollTimes.length };
      }
      return dispatch(event, command, args);
    });
  });
  await page.reload();
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
  await page.getByText("Moving and firing", { exact: true }).waitFor();
  const times = await app.evaluate(() => globalThis.pollTimes);
  assert.ok(times[3] - times[2] >= 1800);
});

test("Dashboard shows startup progress and reports each failure once", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  const failure = "Android capture could not be initialized";
  await app.evaluate(({ ipcMain }) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    globalThis.testSession = { active: false, state: "Ready" };
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", (event, command, args) => {
      if (command === "devices") return { phone: "device" };
      if (command === "state") return globalThis.testSession;
      if (command === "start") {
        return new Promise((resolve, reject) => {
          globalThis.finishStart = (failure) => {
            globalThis.finishStart = null;
            if (!failure) return reject(new Error("timed out"));
            globalThis.testSession = { active: false, failed: true, state: failure };
            resolve(globalThis.testSession);
          };
        });
      }
      return dispatch(event, command, args);
    });
  });
  await page.reload();
  const start = page.getByRole("button", { name: "Start", exact: true });
  const starting = page.getByRole("button", { name: "Starting…", exact: true });
  const dismiss = page.getByRole("button", { name: "Dismiss error", exact: true });
  await start.waitFor();
  const startBounds = await start.boundingBox();
  await start.click();
  await starting.waitFor({ timeout: 2000 });
  assert.ok(await starting.isDisabled());
  assert.deepEqual(await starting.boundingBox(), startBounds);
  await app.evaluate(() => globalThis.finishStart(null));
  await page.getByRole("alert").filter({ hasText: "Couldn’t start the session. The request timed out." }).waitFor({ timeout: 2000 });
  assert.equal(
    (await page.locator(".workspace-error").boundingBox()).x,
    (await page.locator(".dashboard h1").boundingBox()).x,
  );
  await dismiss.click();
  await start.click();
  await starting.waitFor({ timeout: 2000 });
  await app.evaluate((_, message) => globalThis.finishStart(message), failure);
  await page.getByRole("alert").filter({ hasText: failure }).waitFor({ timeout: 2000 });
  const details = page.getByText(failure, { exact: true });
  assert.equal(await details.count(), 1);
  await dismiss.click();
  await details.waitFor({ state: "detached", timeout: 2000 });
  assert.ok(await start.isEnabled());
});

test("Dashboard keeps the result visible when the device disconnects", async (t) => {
  const { app, page } = await (await fixture(t)).launch();
  const serial = "emulator-5554";
  await app.evaluate(({ ipcMain }, serial) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    globalThis.finishedSession = false;
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", (event, command, args) => {
      const finished = globalThis.finishedSession;
      if (command === "devices") return { [serial]: finished ? "offline" : "device" };
      if (command === "state") return finished
        ? { active: false, phase: "time-limit", state: "Session time limit reached" }
        : { active: true, phase: "playing", state: "Moving and firing" };
      return dispatch(event, command, args);
    });
  }, serial);
  await page.reload();
  await page.getByText("Moving and firing", { exact: true }).waitFor();
  await app.evaluate(() => { globalThis.finishedSession = true; });
  const start = page.getByRole("button", { name: "Start", exact: true });
  const result = page.getByText("Session time limit reached", { exact: true });
  await result.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const reconnect = page.getByText("Reconnect the selected device or choose another.", { exact: true });
  await reconnect.waitFor();
  const deviceLabel = page.locator("#selected-android-device");
  const picker = page.getByRole("combobox", { name: "Select Android device" });
  const refresh = page.getByRole("button", { name: "Refresh devices", exact: true });
  await deviceLabel.waitFor();
  const [pickerBox, startBox, noticeBox, refreshBox] = await Promise.all(
    [picker, start, reconnect, refresh].map((control) => control.boundingBox()),
  );
  assert.ok(Math.abs(pickerBox.width - startBox.width) < 1);
  assert.equal(await deviceLabel.textContent(), "Select device");
  assert.ok(await deviceLabel.evaluate((label) => label.scrollWidth === label.clientWidth));
  assert.ok(Math.abs(noticeBox.y + noticeBox.height / 2 - refreshBox.y - refreshBox.height / 2) < 1);
  assert.ok(await result.isVisible());
  assert.ok(await start.isDisabled());
  assert.equal(await start.getAttribute("aria-describedby"), "session-state-detail");
  await picker.click();
  await page.getByRole("option", { name: "Add by address" }).waitFor();
  assert.equal(await page.getByRole("option", { name: new RegExp(serial) }).count(), 0);
});

test("saved bot tokens survive restart and can be forgotten independently", async (t) => {
  const context = await fixture(t);
  let { app, page } = await context.launch();
  async function openSettings() {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Integrations", exact: true }).click();
  }
  await openSettings();
  const panels = () => ["Discord", "Telegram"].map(name =>
    page.locator("form").filter({ has: page.getByRole("heading", { name, exact: true }) }),
  );
  const tokens = ["discord-fixture", "123:telegram-fixture"];
  const config = await page.evaluate(() => window.alyp.request("integrationSettings"));
  if (!config.canSaveToken) {
    assert.equal(await page.getByRole("button", { name: "Save token on this device" }).count(), 0);
    return;
  }
  for (const [index, panel] of panels().entries()) {
    await panel.getByLabel("Bot token").fill(tokens[index]);
    await panel.getByRole("button", { name: "Save token on this device" }).click();
    await panel.getByRole("button", { name: "Forget saved token" }).waitFor();
    assert.equal(await panel.getByLabel("Bot token").inputValue(), "");
  }
  await close(app);
  ({ app, page } = await context.launch());
  await openSettings();
  const [discord, telegram] = panels();
  const db = new DatabaseSync(path.join(context.folder, "workspace.sqlite3"));
  try {
    for (const [index, key] of ["discordToken", "telegramToken"].entries()) {
      const value = db.prepare("SELECT value FROM workspace WHERE key=?").get(key).value;
      assert.match(value, /^encrypted:/);
      assert.equal(await app.evaluate(({ safeStorage }, { value, token }) =>
        safeStorage.decryptString(Buffer.from(value.slice(10), "base64")) === token,
      { value, token: tokens[index] }), true);
    }
    await discord.getByRole("button", { name: "Forget saved token" }).click();
    await discord.getByRole("button", { name: "Forget saved token" }).waitFor({ state: "detached" });
    assert.equal(db.prepare("SELECT value FROM workspace WHERE key='discordToken'").get().value, "");
    assert.equal(await telegram.getByLabel("Bot token").getAttribute("placeholder"), "Use saved token");
    assert.equal(await telegram.getByLabel("Bot token").inputValue(), "");
  } finally {
    db.close();
  }
});

test("trophy push keeps the roster tied to its player and preserves combat settings", async (t) => {
  const context = await fixture(t);
  const profile = 'player_tag = "QQQ"\n[[queue]]\nbrawler = "R T"\nstyle = "survive"\nwins = 2';
  const snapshot = {
    tag: "PPY",
    roster: [{ name: "R-T", trophies: 495 }, { name: "Bull", trophies: 500 }],
  };
  await writeFile(path.join(context.folder, "workspace.json"), JSON.stringify({
    displayName: "Alex", profile, pushRoster: JSON.stringify(snapshot), pushTag: "PPY",
  }));
  const { app, page } = await context.launch();
  await page.getByRole("button", { name: /^Brawlers/ }).click();
  await page.getByRole("searchbox", { name: "Search brawlers" }).waitFor();
  const owned = page.getByRole("checkbox", { name: "Owned only" });
  assert.equal(await owned.count(), 0);
  await page.getByRole("button", { name: /^Edit queue entry 1:/ }).click();
  await page.getByRole("region", { name: "Queue entry editor" }).waitFor();
  await page.getByRole("button", { name: /^Push all to/ }).click();
  const target = page.getByLabel("Trophy target per brawler");
  const queuePreview = page.getByRole("region", { name: "Queue preview" });
  assert.equal(await target.inputValue(), "");
  assert.equal(await queuePreview.count(), 0);
  await target.fill("500");
  await page.getByText("1 of 2 owned brawlers below 500 trophies.").waitFor();
  await target.fill("1000");
  await queuePreview.getByText("495", { exact: true }).waitFor();
  const tag = page.getByLabel("Player tag");
  const formWidth = (await tag.boundingBox()).width;
  await tag.fill("QQQ");
  await queuePreview.waitFor({ state: "detached" });
  assert.equal((await tag.boundingBox()).width, formWidth);
  await tag.fill("#PPY");
  await queuePreview.waitFor();
  await target.fill("495");
  await page.getByText("Every owned brawler has reached 495 trophies.").waitFor();
  assert.equal(await page.locator(".push-roster").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Replace current queue" }).count(), 0);
  await target.fill("500");
  await page.getByRole("button", { name: "Replace current queue" }).click();
  await waitStored(context.folder, /player_tag\s*=\s*"PPY"/);
  const saved = require("smol-toml").parse(stored(context.folder));
  assert.deepEqual(saved.queue.map(row => ({ ...row })), [{ brawler: "R-T", trophies: 500 }]);
  assert.equal(saved.brawler_playstyles.rt, "survive");
  await page.getByRole("button", { name: /^Brawlers/ }).click();
  await page.getByText("Reach 500 trophies", { exact: true }).waitFor();
  await owned.check();
  assert.equal(await page.getByRole("region", { name: "Queue entry editor" }).count(), 0);
  assert.equal(await page.locator(".brawler-catalog button").count(), 2);
  await page.getByRole("button", { name: /^Push all to/ }).click();
  await page.getByText("Queue is up to date.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Replace current queue" }).count(), 0);
  await target.fill("495");
  await page.getByRole("button", { name: "Undo replacement" }).click();
  await waitStored(context.folder, /player_tag\s*=\s*"QQQ"/);
  const restored = parse(stored(context.folder));
  assert.deepEqual(restored.queue.map(row => ({ ...row })), [{ brawler: "R T", wins: 2 }]);
  assert.equal(restored.brawler_playstyles.rt, "survive");
  await target.fill("500");
  await page.getByRole("button", { name: "Replace current queue" }).click();
  await page.getByText("Queue is up to date.", { exact: true }).waitFor();
  await target.fill("501");
  assert.equal(await page.getByRole("button", { name: "Replace current queue" }).isEnabled(), true);
  await target.fill("500");
  await page.getByText("Queue is up to date.", { exact: true }).waitFor();
  await app.evaluate(() => {
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = () => AbortSignal.abort(new DOMException("Fixture timeout", "TimeoutError"));
    globalThis.fetch = async (_url, { signal }) => {
      AbortSignal.timeout = timeout;
      signal.throwIfAborted();
    };
  });
  await page.getByLabel("Brawl Stars API key").fill("fixture-key");
  await page.getByRole("button", { name: "Refresh roster", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Brawl Stars took too long to respond" }).waitFor();
  await page.getByText("Queue is up to date.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Dashboard", exact: true }).click();
  await page.getByRole("combobox", { name: "Game mode", exact: true }).click();
  await page.getByRole("option", { name: "Brawl Ball", exact: true }).click();
  await page.getByRole("button", { name: "Push all to", exact: true }).click();
  await page.getByText("Queue is up to date.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Undo replacement" }).count(), 0);
  for (const reply of [
    { brawlers: [{ name: "Bull", trophies: 400 }] },
    { tag: "#QQQ", brawlers: [] },
    { tag: "#PPY", brawlers: [] },
    { tag: "#PPY", brawlers: [{ name: "Bull", trophies: 500 }, { name: "BULL", trophies: 500 }] },
    { tag: "#PPY", brawlers: [{ name: "R-T", trophies: 495 }, { name: "R T", trophies: 480 }] },
    { tag: "#PPY", brawlers: [{ name: "Bull", trophies: 500 }, { name: "R-T" }] },
  ]) {
    await app.evaluate((_, body) => { globalThis.fetch = async () => Response.json(body); }, reply);
    const error = await page.evaluate(async () => {
      try { await window.alyp.request("pushPreview", { tag: "PPY", token: "test", goal: 500 }); }
      catch (err) { return err.message; }
    });
    assert.match(error, /missing its tag|different player|invalid brawler|no brawler roster|duplicate brawlers/);
    const settings = await page.evaluate(() => window.alyp.request("pushSettings"));
    assert.deepEqual(settings.snapshot.roster, snapshot.roster);
  }
  for (const cancel of [["savePushSettings", { tag: "QQQ" }], ["forgetPushKey", {}]]) {
    await app.evaluate(() => {
      let started;
      globalThis.rosterStarted = new Promise(resolve => { started = resolve; });
      globalThis.fetch = (_, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        started();
      });
    });
    const pending = page.evaluate(async () => {
      try {
        await window.alyp.request("pushPreview", { tag: "PPY", token: "fixture", goal: 600 });
      } catch (error) { return error.message; }
    });
    await app.evaluate(() => globalThis.rosterStarted);
    await page.evaluate(([command, args]) => window.alyp.request(command, args), cancel);
    assert.match(await pending, /superseded/);
  }
  const afterForget = await page.evaluate(() => window.alyp.request("pushSettings"));
  assert.equal(afterForget.hasKey, false);
  assert.equal(afterForget.tag, "#QQQ");
  assert.deepEqual(afterForget.snapshot.roster, snapshot.roster);
  await target.fill("0");
  await queuePreview.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(async () => (await window.alyp.request("pushSettings")).goal), 0);
});

test("adding from filtered results uses the visible brawler and its own targets", async (t) => {
  const context = await fixture(t);
  const profile = '[[queue]]\nbrawler=""\nmatches=0\nwins=0\ntrophies=0\nstyle="balanced"\nreach=0.43\n'
    + 'super_reach=0.43\nlob=false\nsuper_lob=false\nhold_seconds=0\nprojectile_speed=0\nretreat_range=0\n'
    + 'manual_selection=false\nabilities=["hypercharge","super","gadget"]';
  await writeFile(path.join(context.folder, "workspace.json"), JSON.stringify({ displayName: "Alex", profile }));
  const { page } = await context.launch();
  await page.getByRole("button", { name: /^Brawlers/ }).click();
  const search = page.getByRole("searchbox", { name: "Search brawlers" });
  const selection = page.getByRole("region", { name: "Selected brawler" });
  const catalog = page.getByRole("toolbar", { name: "Choose a brawler" });
  const tabStop = catalog.locator('button[tabindex="0"]');
  await tabStop.press("Home");
  await tabStop.press("ArrowRight");
  assert.equal(await catalog.getByRole("button").nth(1).evaluate(el => el === document.activeElement), true);
  await tabStop.press("End");
  await tabStop.press("Enter");
  assert.equal(await catalog.getByRole("button").last().getAttribute("aria-pressed"), "true");
  await tabStop.press("Tab");
  assert.equal(await selection.getByLabel("Target matches").evaluate(el => el === document.activeElement), true);
  await search.fill("mrp");
  await selection.getByRole("heading", { name: "Mr. P" }).waitFor();
  await selection.getByLabel("Target matches").fill("7");
  await search.fill("no matching brawler");
  await page.getByText("No brawlers found.").waitFor();
  assert.equal(await selection.count(), 0);
  await search.fill("Hank");
  assert.equal(await page.getByRole("button", { name: "Select Hank" }).getAttribute("aria-pressed"), "true");
  assert.equal(await selection.getByLabel("Target matches").inputValue(), "0");
  assert.equal(await selection.getByLabel("Target wins").inputValue(), "0");
  assert.equal(await selection.getByLabel("Target trophies").inputValue(), "0");
  assert.equal(await selection.getByRole("button", { name: "Add to queue" }).isEnabled(), true);
  await selection.getByLabel("Target trophies").fill("10000");
  await selection.getByRole("button", { name: "Add to queue" }).click();
  await waitStored(context.folder, /brawler\s*=\s*"Hank"/);
  const { queue } = require("smol-toml").parse(stored(context.folder));
  assert.equal(queue.length, 1);
  const [hank] = queue;
  assert.equal(hank.matches, 0);
  assert.equal(hank.wins, 0);
  assert.equal(hank.trophies, 10000);
  assert.ok(queue.every(row => row.brawler !== "Mr. P"));
});

test("catalog target edits preserve combat settings and keep an unlimited entry last", async (t) => {
  const context = await fixture(t);
  const profile = '[[queue]]\nbrawler = "Shelly"\nwins = 3\nstyle = "support"\nreach = 0.5\n'
    + '\n[[queue]]\nbrawler = "Nita"\nmatches = 0\n';
  await writeFile(path.join(context.folder, "workspace.json"), JSON.stringify({ displayName: "Alex", profile }));
  const { page } = await context.launch();
  await page.getByRole("button", { name: /^Brawlers/ }).click();
  await page.getByRole("button", { name: "Select Shelly", exact: true }).click();
  const selection = page.getByRole("region", { name: "Selected brawler" });
  const update = selection.getByRole("button", { name: "Update queue entry" });
  await selection.getByLabel("Target wins").fill("0");
  assert.equal(await update.isDisabled(), true);
  await selection.getByText("Set a target here. Only the last queue entry can run without one.").waitFor();
  await selection.getByLabel("Target wins").fill("2");
  await update.click();
  await waitStored(context.folder, /wins\s*=\s*2/);
  const saved = require("smol-toml").parse(stored(context.folder)).queue;
  assert.equal(saved[0].wins, 2);
  assert.equal(parse(stored(context.folder)).brawler_playstyles.shelly, "support");
  assert.equal(saved[0].reach, 0.5);
  assert.equal(saved[1].matches, 0);
});

test("a long dashboard queue loads distant portraits and follows the active brawler", async (t) => {
  const context = await fixture(t);
  const catalog = require("../../assets/brawlers.json").filter(item => item.icon);
  const queue = catalog.map(item => ({ brawler: item.name === "R-T" ? "R T" : item.name, matches: 1 }));
  const profile = require("smol-toml").stringify({ queue });
  await writeFile(path.join(context.folder, "workspace.json"), JSON.stringify({ displayName: "Alex", profile }));
  const { app, page } = await context.launch();
  const images = page.getByRole("list", { name: "Queued brawlers" }).locator("img");
  await images.first().evaluate(image => image.decode());
  assert.equal(await images.count(), queue.length);
  assert.equal(await images.last().evaluate(image => image.complete), false);
  await images.last().scrollIntoViewIfNeeded();
  await images.last().evaluate(image => image.decode());
  assert.ok(await images.last().evaluate(image => image.naturalWidth > 0));
  const imported = page.getByRole("button", { name: /Edit queue entry \d+: R T$/ }).locator("img");
  assert.equal(await imported.getAttribute("src"), "brawlers/rt.png");

  await app.evaluate(({ ipcMain }, last) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    globalThis.activeEntry = last;
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", (event, command, args) => {
      if (command === "devices") return { "fixture-device": "device" };
      if (command === "state") return {
        active: true, phase: "playing", state: "Moving", queue_index: globalThis.activeEntry,
      };
      return dispatch(event, command, args);
    });
  }, queue.length - 1);
  await page.reload();
  const strip = page.getByRole("list", { name: "Queued brawlers" });
  const active = strip.locator('[aria-current="step"]');
  await active.waitFor();
  assert.equal(await active.getAttribute("data-queue-index"), String(queue.length - 1));
  const visible = (await strip.boundingBox()).x + (await strip.boundingBox()).width;
  const card = await active.boundingBox();
  assert.ok(card.x > 0 && card.x + card.width <= visible + 1);
  await strip.evaluate(el => el.scrollTo({ left:0, behavior:"instant" }));
  await app.evaluate(() => { globalThis.activeEntry -= 1; });
  await strip.locator(`[aria-current="step"][data-queue-index="${queue.length - 2}"]`).waitFor();
  assert.ok(await strip.evaluate(el => el.scrollLeft > 0));
});

test("queue dragging scrolls at the edge and preserves the entry being edited", async (t) => {
  const context = await fixture(t);
  const queue = ["Shelly", "Bull", "Shelly", ...Array.from({length:15}, (_, i) => "Brawler " + i)].map(
    (brawler, index) => ({ brawler, matches:index + 1 }),
  );
  const profile = require("smol-toml").stringify({ queue });
  await writeFile(path.join(context.folder, "workspace.json"), JSON.stringify({ displayName:"Alex", profile }));
  const { app, page } = await context.launch();
  const strip = page.getByRole("list", { name:"Queued brawlers" });
  const tiles = strip.getByRole("listitem");
  await tiles.first().dragTo(tiles.nth(1));
  assert.deepEqual((await tiles.locator("strong").allTextContents()).slice(0,3), ["Bull", "Shelly", "Shelly"]);
  await page.getByRole("button", { name:"Brawlers", exact:true }).click();
  const editor = page.getByRole("region", { name:"Queue entry editor" });
  assert.equal(await editor.count(), 0);
  await page.getByRole("button", { name:"Edit queue entry 2: Shelly", exact:true }).click();
  await editor.getByRole("heading", { name:"Edit entry 2", exact:true }).waitFor();
  await tiles.first().dragTo(tiles.nth(2));
  await editor.getByRole("heading", { name:"Edit entry 1", exact:true }).waitFor();
  assert.equal(await editor.getByRole("spinbutton", { name:"Matches", exact:true }).inputValue(), "1");
  await page.getByRole("button", { name:"Done editing", exact:true }).click();

  await page.getByRole("button", { name:"Dashboard", exact:true }).click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 590));
  await page.waitForFunction(() => innerWidth === 900);
  await strip.evaluate(el => el.scrollTo({ left:0, behavior:"instant" }));
  const start = await tiles.first().boundingBox();
  const view = await strip.boundingBox();
  const y = start.y + start.height / 2;
  await page.mouse.move(start.x + 36, y);
  await page.mouse.down();
  await page.mouse.move(start.x + 65, y, {steps:4});
  await page.mouse.move(view.x + view.width - 65, y, {steps:8});
  try {
    await page.waitForFunction(
      () => document.querySelector(".queue-strip").scrollLeft > 180,
      null, {timeout:3000},
    );
    await strip.locator('[data-drop="after"]').waitFor();
    await page.mouse.move(view.x + view.width - 66, y);
  } finally {
    await page.mouse.up();
  }
  const moved = tiles.filter({ has: page.getByText("1 match", { exact:true }) });
  assert.ok(Number(await moved.getAttribute("data-queue-index")) >= 2);
  assert.equal(await strip.locator("[data-drop]").count(), 0);
});

test("the sidebar dancer preference survives a restart", async (t) => {
  const context = await fixture(t);
  const first = await context.launch();
  await first.page.locator(".sidebar-art img").waitFor();
  async function appearance(page) {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Appearance", exact: true }).click();
    return page.getByRole("checkbox", { name: "Show sidebar dancer" });
  }
  const firstDancer = await appearance(first.page);
  const card = first.page.locator(".personalization-card");
  for (const width of [440, 280]) {
    const layout = await card.evaluate((element, width) => {
      element.style.maxWidth = width + "px";
      const bounds = (selector) => element.querySelector(selector).getBoundingClientRect();
      const name = bounds("input"), save = bounds("button"), dancer = bounds(".checkbox-label");
      return {
        fits: save.right <= element.getBoundingClientRect().right && element.scrollWidth <= element.clientWidth,
        stacked: save.top >= name.bottom,
        gap: dancer.top - Math.max(name.bottom, save.bottom),
      };
    }, width);
    assert.ok(layout.fits);
    assert.equal(layout.stacked, width === 280);
    assert.ok(layout.gap >= 12);
  }
  await firstDancer.uncheck();
  await first.page.locator(".sidebar-art img").waitFor({ state: "detached" });
  await close(first.app);
  const { page } = await context.launch();
  const dancer = await appearance(page);
  assert.equal(await dancer.isChecked(), false);
  assert.equal(await page.locator(".sidebar-art img").count(), 0);
  await dancer.check();
  await page.locator(".sidebar-art img").waitFor();
});

test("queue keyboard navigation and reordering keep focus and the unlimited entry last", async (t) => {
  const context = await fixture(t);
  const queue = ["Shelly", "Nita", "Bull", "Colt", "Rico", "Brock", "Bo", "Buzz"].map(
    (brawler, index) => ({ brawler, matches: index === 7 ? 0 : index + 1 }),
  );
  const profile = require("smol-toml").stringify({ queue });
  await writeFile(path.join(context.folder, "workspace.json"), JSON.stringify({ displayName: "Alex", profile }));
  const { app, page } = await context.launch();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(780, 540));
  await page.waitForFunction(() => innerWidth === 780);
  const strip = page.getByRole("list", { name: "Queued brawlers" });
  const entry = (index) => strip.locator(`.queue-tile-main[id="queue-entry-${index}"]`);
  const focused = (index) => strip.locator(`#queue-entry-${index}:focus`).waitFor({ timeout: 2000 });
  const names = () => strip.locator("strong").allTextContents();

  const scrollbar = page.getByRole("slider", { name: "Scroll brawler queue" });
  const track = await scrollbar.boundingBox();
  assert.ok(track && track.y + track.height <= (await strip.boundingBox()).y + 1);
  await page.mouse.move(track.x + 8, track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width - 1, track.y + track.height / 2, { steps: 8 });
  await page.mouse.up();
  assert.ok(await strip.evaluate(el => el.scrollWidth - el.clientWidth - el.scrollLeft <= 1));
  await scrollbar.press("Home");
  assert.equal(await strip.evaluate(el => el.scrollLeft), 0);
  await entry(0).press("End");
  await focused(7);
  await page.waitForFunction(() => document.querySelector(".queue-scrollbar").valueAsNumber >= 99);
  assert.ok(await strip.evaluate(element => element.scrollLeft > 0));
  assert.ok(await entry(7).evaluate(button => {
    const card = button.parentElement.getBoundingClientRect();
    const viewport = button.closest(".queue-strip").getBoundingClientRect();
    return card.left >= viewport.left && card.right <= viewport.right + 1;
  }));
  await page.keyboard.press("Alt+ArrowLeft");
  assert.equal((await names()).at(-1), "Buzz");
  assert.equal(await strip.getByRole("listitem").last().getAttribute("draggable"), "false");
  await page.keyboard.press("ArrowLeft");
  await focused(6);
  await page.keyboard.press("Alt+ArrowRight");
  assert.equal((await names()).at(-1), "Buzz");
  await page.keyboard.press("Alt+ArrowLeft");
  await focused(5);
  assert.deepEqual((await names()).slice(-3), ["Bo", "Brock", "Buzz"]);

  const tiles = strip.getByRole("listitem");
  await tiles.nth(6).dragTo(tiles.last());
  assert.deepEqual((await names()).slice(-3), ["Bo", "Brock", "Buzz"]);
  await entry(5).press("Enter");
  const editor = page.getByRole("region", { name: "Queue entry editor" });
  await editor.getByRole("heading", { name: "Edit entry 6", exact: true }).waitFor();
  await entry(5).press("Alt+ArrowLeft");
  await focused(4);
  await editor.getByRole("heading", { name: "Edit entry 5", exact: true }).waitFor();
  await strip.getByRole("button", { name: "Remove queue entry 8: Buzz", exact: true }).press("Enter");
  await focused(6);
  assert.equal((await names()).at(-1), "Brock");
});

test("logs stay in place after a session ends and keep focus when paging", async (t) => {
  const context = await fixture(t);
  const data = path.join(context.folder, "Alyp");
  await mkdir(data);
  const database = path.join(data, "matches.sqlite3");
  const db = new DatabaseSync(database);
  try {
    db.exec("CREATE TABLE session_events (id INTEGER PRIMARY KEY, run TEXT, recorded TEXT, serial TEXT, mode TEXT, level TEXT, message TEXT)");
    const insert = db.prepare("INSERT INTO session_events VALUES (NULL, 'session', '2026-01-01T12:00:00Z', 'phone', 'play', 'info', ?)");
    db.exec("BEGIN");
    for (let index = 1; index <= 430; index++) insert.run("Event " + index);
    db.exec("COMMIT");
  } finally {
    db.close();
  }

  const { app, page } = await context.launch();
  await app.evaluate(({ ipcMain }) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    globalThis.logFixture = { active: true, requests: 0, hold: false };
    ipcMain.removeHandler("alyp");
    ipcMain.handle("alyp", async (event, command, args) => {
      const fixture = globalThis.logFixture;
      if (command === "devices") return { phone: "device" };
      if (command === "state") return {
        active: fixture.active,
        phase: fixture.active ? "playing" : "ready",
        state: fixture.active ? "Playing" : "Ready",
      };
      if (command === "events") {
        fixture.requests++;
        fixture.revision = args.revision;
        if (fixture.hold) await new Promise(resolve => { fixture.release = resolve; });
      }
      return dispatch(event, command, args);
    });
  });
  await page.reload();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(780, 540));
  await page.waitForFunction(() => innerWidth === 780);
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
  await page.getByRole("button", { name: "Logs", exact: true }).click();
  const viewport = page.getByRole("region", { name: "Session output" });
  const newest = viewport.getByText("Event 430", { exact: true });
  const appended = viewport.getByText("A later error", { exact: true });
  function appendEvent(message) {
    const writer = new DatabaseSync(database);
    try {
      writer.prepare("INSERT INTO session_events VALUES (NULL, 'session', '2026-01-01T12:01:00Z', 'phone', 'play', 'error', ?)").run(message);
    } finally {
      writer.close();
    }
  }
  await newest.waitFor();
  const layout = await viewport.evaluate(output => {
    const feed = output.getBoundingClientRect();
    return {
      headerOffset: output.querySelector(".console-session header").getBoundingClientRect().top - feed.top,
      footerGap: output.parentElement.querySelector(".console-bar").getBoundingClientRect().top - feed.bottom,
      height: output.clientHeight,
    };
  });
  assert.ok(Math.abs(layout.headerOffset) < 1);
  assert.ok(Math.abs(layout.footerGap) < 1);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(900, 660));
  await page.waitForFunction(previousHeight => {
    const output = document.querySelector(".console-viewport");
    return innerWidth === 900 && output.clientHeight !== previousHeight;
  }, layout.height);
  await page.waitForFunction(() => {
    const output = document.querySelector(".console-viewport");
    return Math.abs(output.scrollHeight - output.clientHeight - output.scrollTop) <= 1;
  });
  await viewport.evaluate(element => { element.scrollTop = 0; });
  await page.getByRole("button", { name: "Follow latest", pressed: false }).waitFor();
  await page.getByRole("heading", { name: "Paused view", exact: true }).waitFor();
  const requests = await app.evaluate(() => globalThis.logFixture.requests);
  appendEvent("A later error");
  await page.clock.install();
  await app.evaluate(() => { globalThis.logFixture.active = false; });
  await page.clock.runFor(1250);
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "detached" });
  await page.clock.runFor(250);
  await page.evaluate(() => window.alyp.request("init"));
  assert.equal(await app.evaluate(() => globalThis.logFixture.requests), requests);
  assert.equal(await appended.count(), 0);
  assert.equal(await viewport.evaluate(element => element.scrollTop), 0);

  await app.evaluate(() => { globalThis.logFixture.hold = true; });
  await page.getByRole("button", { name: "Refresh", exact: true }).press("Enter");
  await page.clock.runFor(250);
  await viewport.locator("ol").waitFor();
  assert.equal(await newest.count(), 1);
  assert.equal(await viewport.evaluate(element => element.scrollTop), 0);
  await viewport.and(page.locator('[aria-busy="true"]')).waitFor();
  await page.evaluate(() => window.alyp.request("init"));
  assert.equal(await app.evaluate(() => globalThis.logFixture.revision), 430);
  await app.evaluate(() => {
    const fixture = globalThis.logFixture;
    fixture.hold = false;
    fixture.release();
  });
  await appended.waitFor();
  const older = page.getByRole("button", { name: "Older", exact: true });
  await older.press("Enter");
  await page.clock.runFor(250);
  await viewport.getByText("Event 231", { exact: true }).waitFor();
  assert.ok(await viewport.evaluate(element => element === document.activeElement));
  appendEvent("The latest error");
  await page.getByRole("button", { name: "Newer", exact: true }).press("Enter");
  await page.clock.runFor(250);
  await appended.waitFor();
  assert.ok(await viewport.evaluate(element => element === document.activeElement));
  const latestError = viewport.getByText("The latest error", { exact: true });
  assert.equal(await latestError.count(), 0);
  await page.getByRole("button", { name: "Follow latest", pressed: false }).press("Enter");
  await page.clock.runFor(250);
  await page.getByRole("button", { name: "Follow latest", pressed: true }).waitFor();
  await latestError.waitFor();
  await page.getByRole("searchbox", { name: "Search events" }).fill("later ERROR");
  await page.clock.runFor(250);
  await newest.waitFor({ state: "detached" });
  await appended.waitFor();
  assert.equal(await latestError.count(), 0);
  assert.equal(await appended.locator("mark").textContent(), "later error");
  await page.getByRole("button", { name: "Clear search" }).click();
  assert.equal(await page.getByRole("searchbox", { name: "Search events" }).inputValue(), "");
  assert.equal(await page.getByRole("searchbox", { name: "Search events" }).evaluate(el => el === document.activeElement), true);
});

test("editing the player tag supersedes a pending roster refresh in the form", async (t) => {
  const context = await fixture(t);
  const { app, page } = await context.launch();
  await app.evaluate(() => {
    let started;
    globalThis.firstRosterStarted = new Promise(resolve => { started = resolve; });
    globalThis.fetch = (url, { signal }) => {
      if (url.endsWith("PPY")) {
        globalThis.firstRosterSignal = signal;
        return new Promise(resolve => {
          globalThis.finishFirstRoster = () => resolve(Response.json({
            tag: "#PPY", brawlers: [{ name: "Bull", trophies: 100 }],
          }));
          started();
        });
      }
      return Promise.resolve(Response.json({
        tag: "#QQQ", brawlers: [{ name: "Nita", trophies: 200 }],
      }));
    };
  });
  await page.getByRole("button", { name: /^Push all to/ }).click();
  const tag = page.getByLabel("Player tag");
  const preview = page.getByRole("button", { name: "Preview queue" });
  await tag.fill("#PPY");
  await page.getByLabel("Trophy target per brawler").fill("500");
  await page.getByLabel("Brawl Stars API key").fill("fixture");
  await preview.click();
  await app.evaluate(() => globalThis.firstRosterStarted);
  await tag.fill("#QQQ");
  await preview.click();
  await page.locator(".push-roster").getByText("Nita").waitFor();
  assert.equal(await app.evaluate(() => globalThis.firstRosterSignal.aborted), true);
  await app.evaluate(() => globalThis.finishFirstRoster());
  await page.getByRole("button", { name: "Replace current queue" }).click();
  await waitStored(context.folder, /player_tag\s*=\s*"QQQ"/);
  assert.equal(require("smol-toml").parse(stored(context.folder)).queue[0].brawler, "Nita");
  assert.equal(await page.getByRole("alert").count(), 0);
});

test("a late cached roster cannot interrupt a live refresh for the same account", async (t) => {
  const context = await fixture(t);
  const { app, page } = await context.launch();
  await app.evaluate(({ ipcMain }) => {
    const dispatch = ipcMain._invokeHandlers.get("alyp");
    ipcMain.removeHandler("alyp");
    let cachedStarted, refreshStarted;
    globalThis.cachedStarted = new Promise(resolve => { cachedStarted = resolve; });
    globalThis.refreshStarted = new Promise(resolve => { refreshStarted = resolve; });
    ipcMain.handle("alyp", (event, command, args) => {
      if (command !== "cachedRoster" || args.tag !== "QQQ") return dispatch(event, command, args);
      return new Promise(resolve => {
        globalThis.finishCached = () => resolve({ tag: "QQQ", name: "Cached player", roster: [{ name: "Bull", trophies: 300 }] });
        cachedStarted();
      });
    });
    globalThis.fetch = async () => new Promise(resolve => {
      globalThis.finishRefresh = () => resolve(Response.json({
        tag: "#QQQ", name: "Live player", brawlers: [{ name: "Nita", trophies: 200 }],
      }));
      refreshStarted();
    });
  });
  await page.getByRole("button", { name: /^Push all to/ }).click();
  await page.getByLabel("Player tag").fill("#QQQ");
  await app.evaluate(() => globalThis.cachedStarted);
  await page.getByLabel("Trophy target per brawler").fill("500");
  await page.getByLabel("Brawl Stars API key").fill("fixture");
  await page.getByRole("button", { name: "Preview queue" }).click();
  await app.evaluate(() => globalThis.refreshStarted);
  await app.evaluate(() => globalThis.finishCached());
  await delay(150);
  assert.equal(await page.getByRole("heading", { name: "Cached player" }).count(), 0);
  await app.evaluate(() => globalThis.finishRefresh());
  await page.getByRole("heading", { name: "Live player" }).waitFor();
  assert.deepEqual(await page.locator(".push-roster .push-brawler").allTextContents(), ["Nita"]);
});

test("switching accounts offline restores each saved roster after restart", async (t) => {
  const context = await fixture(t);
  const original = { tag: "PPY", roster: [{ name: "Bull", trophies: 400 }] };
  await writeFile(path.join(context.folder, "workspace.json"), JSON.stringify({
    displayName: "Alex", pushRoster: JSON.stringify(original), pushTag: "PPY",
  }));
  let { app, page } = await context.launch();
  await app.evaluate(() => {
    globalThis.fetch = async () => Response.json({
      tag: "#QQQ", name: "Second player", brawlers: [{ name: "Nita", trophies: 300 }],
    });
  });
  await page.evaluate(() => window.alyp.request("pushPreview", { tag: "QQQ", token: "test", goal: 500 }));
  await close(app);
  ({ app, page } = await context.launch());
  await app.evaluate(() => { globalThis.fetch = async () => { throw Error("Offline"); }; });
  await page.getByRole("button", { name: /^Push all to/ }).click();
  const rows = page.locator(".push-roster .push-brawler");
  for (const [tag, brawler] of [["QQQ", "Nita"], ["PPY", "Bull"], ["QQQ", "Nita"]]) {
    await page.getByLabel("Player tag").fill("#" + tag);
    await rows.filter({ hasText: brawler }).waitFor();
    assert.deepEqual(await rows.allTextContents(), [brawler]);
  }
});

test(
  "portable data switches on restart and moves with the installation",
  { skip: !process.env.ALYP_TEST_EXE || !["win32", "darwin"].includes(process.platform), timeout: 60000 },
  async (t) => {
    const context = await fixture(t);
    const installation = path.join(context.folder, "Portable Alyp");
    const source = path.dirname(path.resolve(process.env.ALYP_TEST_EXE));
    async function install(directory, destination) {
      await mkdir(destination);
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (directory === source && entry.name.toLowerCase() === "alyp-data") continue;
        const from = path.join(directory, entry.name);
        const to = path.join(destination, entry.name);
        if (entry.isDirectory()) await install(from, to);
        else {
          assert.ok(entry.isFile(), "Unexpected portable bundle entry: " + entry.name);
          try {
            await link(from, to);
          } catch (error) {
            if (!["EXDEV", "EPERM", "ENOTSUP", "EMLINK"].includes(error.code)) throw error;
            await copyFile(from, to);
          }
        }
      }
    }
    const mac = process.platform === "darwin";
    if (mac) {
      await mkdir(installation);
      await promisify(execFile)("/usr/bin/ditto", [path.resolve(source, "../.."), path.join(installation, "Alyp.app")]);
    } else {
      await install(source, installation);
    }
    const executable = mac ? "Alyp.app/Contents/MacOS/Alyp" : "Alyp.exe";
    let portableExe = path.join(installation, executable);
    const portable = path.join(installation, "Alyp-data");
    const user = path.join(context.folder, "Alyp");
    async function seed(workspace, history, name, brawler, tag) {
      await mkdir(workspace, { recursive: true });
      await mkdir(history, { recursive: true });
      await writeFile(path.join(workspace, "workspace.json"), JSON.stringify({
        displayName: name,
        profile: `player_tag = "${tag}"\n[[queue]]\nbrawler = "${brawler}"\nmatches = 1\n`,
      }));
      const db = new DatabaseSync(path.join(history, "matches.sqlite3"));
      try {
        db.exec("CREATE TABLE matches (id INTEGER PRIMARY KEY, ended TEXT, brawler TEXT, outcome TEXT, seconds REAL, mode TEXT)");
        db.prepare("INSERT INTO matches VALUES (1, ?, ?, 'win', 60, 'play')").run("2026-01-01T12:00:00Z", brawler);
      } finally {
        db.close();
      }
    }
    const showHistory = (page) => page.getByRole("button", { name: "History", exact: true }).click();
    const historyRow = (page, brawler) => page.getByRole("row").filter({ hasText: brawler });
    await seed(context.folder, user, "Local player", "Shelly", "PPY");
    let { app, page } = await context.launch({ portableExe });
    await page.getByRole("heading", { name: /, Local player$/ }).waitFor();
    await showHistory(page);
    await historyRow(page, "Shelly").waitFor();
    await seed(path.join(portable, "workspace"), path.join(portable, "history"), "Portable player", "Nita", "QQQ");
    await page.getByRole("button", { name: "Dashboard", exact: true }).click();
    await showHistory(page);
    await historyRow(page, "Shelly").waitFor({ timeout: 3000 });
    assert.equal(await historyRow(page, "Nita").count(), 0);
    await close(app);

    ({ app, page } = await context.launch({ portableExe, portableStorage: true }));
    await page.getByRole("heading", { name: /, Portable player$/ }).waitFor();
    await showHistory(page);
    await historyRow(page, "Nita").waitFor();
    await close(app);

    const relocated = path.join(context.folder, "Moved Alyp");
    const deadline = Date.now() + 3000;
    for (;;) {
      try {
        await rename(installation, relocated);
        break;
      } catch (error) {
        if (process.platform !== "win32" || error.code !== "EPERM" || Date.now() >= deadline) throw error;
        await delay(100);
      }
    }
    portableExe = path.join(relocated, executable);
    ({ app, page } = await context.launch({ portableExe, portableStorage: true }));
    await page.getByRole("heading", { name: /, Portable player$/ }).waitFor();
    const profile = await page.evaluate(() => window.alyp.request("init"));
    assert.equal(parse(profile.profile).player_tag, "QQQ");
    await showHistory(page);
    await historyRow(page, "Nita").waitFor();
    assert.equal(await historyRow(page, "Shelly").count(), 0);
  },
);

test(
  "display name, account, roster, device and history survive a full restart",
  { timeout: 60000 },
  async (t) => {
    const context = await fixture(t, "");
    const historyFolder = path.join(context.folder, "Alyp");
    await mkdir(historyFolder);
    const history = new DatabaseSync(
      path.join(historyFolder, "matches.sqlite3"),
    );
    history.exec(`
      CREATE TABLE matches (id INTEGER PRIMARY KEY, ended TEXT, brawler TEXT, outcome TEXT, seconds REAL, mode TEXT);
      INSERT INTO matches VALUES (1, '2026-01-01T12:00:00Z', 'Shelly', 'win', 60, 'play');
    `);
    history.close();

    async function mockOfficialApi(app) {
      await app.evaluate(() => {
        globalThis.fetch = async (url, options) => {
          if (url !== "https://api.brawlstars.com/v1/players/%23PPY")
            throw Error("Wrong player request");
          if (options.headers.Authorization !== "Bearer fixture-key")
            return new Response(null, { status: 403 });
          return Response.json({
            tag: "#PPY",
            name: "Saved player",
            brawlers: [
              { name: "SHELLY", trophies: 400, power: 8 },
              { name: "NITA", trophies: 200, power: 6 },
            ],
          });
        };
      });
    }
    const openPush = (page) =>
      page.getByRole("button", { name: "Push all to", exact: true }).click();
    const preview = (page) =>
      page.getByRole("button", { name: "Preview queue", exact: true }).click();
    const openIntegrations = async (page) => {
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Integrations", exact: true })
        .click();
    };
    const goalAlerts = (page) =>
      page
        .getByRole("checkbox", { name: "Goal alerts by direct message" })
        .first();

    let { app, page } = await context.launch({ welcome: true });
    const name = page.getByRole("textbox", { name: "Your name" });
    const next = page.getByRole("button", { name: "Continue", exact: true });
    assert.equal(await next.isDisabled(), true);
    assert.ok(await name.evaluate((field) => field === document.activeElement));
    await app.evaluate(({ ipcMain }) => {
      const dispatch = ipcMain._invokeHandlers.get("alyp");
      let fail = true;
      ipcMain.removeHandler("alyp");
      ipcMain.handle("alyp", (event, command, args) => {
        if (command === "saveDisplayName" && fail) {
          fail = false;
          throw Error("Could not save name");
        }
        return dispatch(event, command, args);
      });
    });
    await name.fill("Alex");
    await name.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Could not save name" }).waitFor();
    assert.equal(await name.inputValue(), "Alex");
    await name.fill("  Léa  ");
    assert.equal(await name.getAttribute("aria-describedby"), null);
    await name.press("Enter");
    await page.getByRole("heading", { name: /, Léa$/ }).waitFor();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Appearance", exact: true }).click();
    await page.getByRole("textbox", { name: "Display name" }).fill("Zoé");
    await page.getByRole("button", { name: "Save name", exact: true }).click();
    await page.getByRole("button", { name: /^Dashboard/ }).click();
    await page.getByRole("heading", { name: /, Zoé$/ }).waitFor();
    await page.evaluate(() =>
      window.alyp.request("rememberDevice", {
        device: "127.0.0.1:5555",
        deviceAddress: "127.0.0.1:5555",
      }),
    );
    await mockOfficialApi(app);
    await openPush(page);
    await page.getByLabel("Player tag").fill("#ppy");
    await page.getByLabel("Brawl Stars API key").fill("fixture-key");
    await page.getByLabel("Trophy target per brawler").fill("650");
    await preview(page);
    await page.getByRole("heading", { name: "Saved player" }).waitFor();
    await page.getByRole("combobox", { name: "Trophy run order" }).click();
    await page.getByRole("option", { name: "Lowest trophies first" }).click();
    await openIntegrations(page);
    await page.getByLabel("Server ID").fill("12345");
    await goalAlerts(page).click();
    await close(app);

    ({ app, page } = await context.launch());
    await page.getByRole("heading", { name: /, Zoé$/ }).waitFor();
    const init = await page.evaluate(() => window.alyp.request("init"));
    assert.equal(init.device, "127.0.0.1:5555");
    assert.equal(init.displayName, "Zoé");
    assert.equal(init.deviceAddress, "127.0.0.1:5555");
    assert.equal(init.roster.length, 2);
    await openPush(page);
    await page.getByText("Last saved roster", { exact: false }).waitFor();
    assert.equal(await page.getByLabel("Player tag").inputValue(), "#PPY");
    assert.equal(
      await page.getByLabel("Trophy target per brawler").inputValue(),
      "650",
    );
    const key = page.getByLabel("Brawl Stars API key");
    assert.equal(await key.inputValue(), "");
    const encrypted = await app.evaluate(({ safeStorage }) =>
      safeStorage.isEncryptionAvailable() &&
      (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text")
    );
    assert.equal(await key.getAttribute("placeholder"), encrypted ? "Use saved key" : null);
    const db = new DatabaseSync(path.join(context.folder, "workspace.sqlite3"));
    try {
      const value = db.prepare("SELECT value FROM workspace WHERE key='pushKey'").get()?.value;
      if (encrypted) assert.match(value, /^encrypted:/);
      assert.ok(!value?.includes("fixture-key"));
    } finally {
      db.close();
    }
    assert.deepEqual(
      await page.locator(".push-roster .push-brawler").allTextContents(),
      ["NITA", "SHELLY"],
    );
    const saved = await page.evaluate(() =>
      window.alyp.request("pushSettings"),
    );
    assert.equal(saved.hasKey, encrypted);
    assert.equal(JSON.stringify(saved).includes("fixture-key"), false);
    await mockOfficialApi(app);
    await key.fill("bad-replacement");
    await page.getByRole("button", { name: "Refresh roster", exact: true }).click();
    await page
      .getByRole("alert")
      .filter({ hasText: "rejected the API key" })
      .waitFor();
    await key.fill(encrypted ? "" : "fixture-key");
    await page.getByRole("button", { name: "Refresh roster", exact: true }).click();
    await page
      .getByText("Last saved roster", { exact: false })
      .waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Forget saved key" }).click();
    await page
      .getByRole("button", { name: "Forget saved key" })
      .waitFor({ state: "detached" });

    await openIntegrations(page);
    await page.getByLabel("Server ID").waitFor();
    assert.equal(await page.getByLabel("Server ID").inputValue(), "12345");
    assert.equal(await goalAlerts(page).isChecked(), true);
    await page.getByRole("button", { name: "Data", exact: true }).click();
    await app.evaluate(({ shell }) => {
      globalThis.openedDataFolders = [];
      shell.openPath = async (folder) => {
        globalThis.openedDataFolders.push(folder);
        return "";
      };
    });
    await page.getByRole("button", { name: "Open workspace folder" }).click();
    await page.getByRole("button", { name: "Open history folder" }).click();
    await page.locator('.shell[aria-busy="false"]').waitFor();
    assert.deepEqual(await app.evaluate(() => globalThis.openedDataFolders), [
      context.folder,
      historyFolder,
    ]);
    await close(app);

    ({ app, page } = await context.launch());
    const restored = await page.evaluate(() =>
      window.alyp.request("pushSettings"),
    );
    assert.equal(restored.hasKey, false);
    assert.equal(restored.tag, "#PPY");
    await page.getByRole("button", { name: "History", exact: true }).click();
    await page.getByText("Shelly", { exact: true }).waitFor();
    await close(app);
  },
);
test(
  "native window close preserves immediate edits, open-picker cancellation and unfinished TOML",
  { timeout: 60000 },
  async (t) => {
    const context = await fixture(t);
    let { app, page } = await context.launch();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("button", { name: "Advanced performance", exact: true })
      .click();
    await page.getByLabel("Combat FPS", { exact: true }).fill("7");
    await close(app);
    assert.match(stored(context.folder), /combat_fps = 7/);

    ({ app, page } = await context.launch());
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("button", { name: "Advanced performance", exact: true })
      .click();
    assert.equal(
      await page.getByLabel("Combat FPS", { exact: true }).inputValue(),
      "7",
    );
    await page.getByLabel("Combat FPS", { exact: true }).fill("9");
    await page.getByRole("navigation", { name: "Workspace", exact: true }).getByRole("button", { name: "Brawlers", exact: true }).click();
    await page
      .getByRole("button", { name: "Export profile…", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: "Export profile", exact: true })
      .waitFor();
    await close(app);
    assert.match(stored(context.folder), /combat_fps = 9/);

    ({ app, page } = await context.launch());
    await page
      .getByRole("navigation", { name: "Workspace", exact: true }).getByRole("button", { name: "Brawlers", exact: true })
      .click();
    await page
      .getByRole("button", { name: "TOML source", exact: true })
      .click();
    const unfinished = '[[queue]]\nbrawler = "unfinished';
    await page
      .getByRole("textbox", { name: "TOML source", exact: true })
      .fill(unfinished);
    await close(app);
    assert.equal(stored(context.folder), unfinished);
    ({ app, page } = await context.launch());
    await page
      .getByRole("navigation", { name: "Workspace", exact: true }).getByRole("button", { name: "Brawlers", exact: true })
      .click();
    await page
      .getByRole("button", { name: "TOML source", exact: true })
      .click();
    assert.equal(
      await page
        .getByRole("textbox", { name: "TOML source", exact: true })
        .inputValue(),
      unfinished,
    );
    await close(app);
  },
);
test(
  "a failed close save keeps the window open, can retry, or discards only the pending edit",
  { timeout: 60000 },
  async (t) => {
    const context = await fixture(t);
    let { app, page } = await context.launch();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByLabel("Session limit (minutes)", { exact: true })
      .fill("17");
    await waitStored(context.folder, /minutes = 17/);
    const db = new DatabaseSync(path.join(context.folder, "workspace.sqlite3"));
    const block = () =>
      db.exec(
        "CREATE TRIGGER deny_workspace BEFORE INSERT ON workspace WHEN NEW.key='profile' BEGIN SELECT RAISE(ABORT,'Test storage failure'); END",
      );
    try {
      block();
      await page
        .getByLabel("Session limit (minutes)", { exact: true })
        .fill("18");
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].close(),
      );
      const dialog = page.getByRole("dialog", {
        name: "Could not save workspace",
        exact: true,
      });
      await dialog.waitFor();
      assert.match(stored(context.folder), /minutes = 17/);
      if (process.env.ALYP_TEST_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-workspace-error.png",
          ),
        });
      db.exec("DROP TRIGGER deny_workspace");
      let closed = app.waitForEvent("close");
      await dialog
        .getByRole("button", { name: "Try again", exact: true })
        .click();
      await closed;
      assert.match(stored(context.folder), /minutes = 18/);

      ({ app, page } = await context.launch());
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .click();
      block();
      await page
        .getByLabel("Session limit (minutes)", { exact: true })
        .fill("19");
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].close(),
      );
      await page
        .getByRole("dialog", { name: "Could not save workspace", exact: true })
        .waitFor();
      closed = app.waitForEvent("close");
      await page
        .getByRole("button", { name: "Quit without saving", exact: true })
        .click();
      await closed;
      assert.match(stored(context.folder), /minutes = 18/);
    } finally {
      db.close();
    }
  },
);
test(
  "a crashed or unresponsive renderer cannot block exit or lose the already buffered profile",
  { timeout: 60000 },
  async (t) => {
    const context = await fixture(t);
    for (const crash of [true, false]) {
      const { app, page } = await context.launch();
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .click();
      const value = crash ? "21" : "22";
      await page
        .getByLabel("Session limit (minutes)", { exact: true })
        .fill(value);
      const snapshot = await page.evaluate(() => window.alyp.request("init"));
      assert.match(snapshot.profile, new RegExp("minutes = " + value));
      if (crash) {
        const crashed = page.waitForEvent("crash");
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer(),
        );
        await crashed;
      } else {
        page
          .evaluate(() => {
            while (true) {}
          })
          .catch(() => {});
        await delay(50);
      }
      await close(app);
      assert.match(stored(context.folder), new RegExp("minutes = " + value));
    }
  },
);

test(
  "closing a blocked renderer reaps an unresponsive engine within the window deadline",
  { timeout: 30000 },
  async (t) => {
    const context = await fixture(t);
    const { app, page } = await context.launch();
    await app.evaluate(({ app }, node) => {
      const path = process.getBuiltinModule("path");
      const load = process
        .getBuiltinModule("module")
        .createRequire(path.join(app.getAppPath(), "main.cjs"));
      const { Engine } = load("./engine.cjs");
      const request = Engine.prototype.request;
      Engine.prototype.request = async function (data) {
        if (data.cmd !== "devices") return request.call(this, data);
        Engine.prototype.request = request;
        if (this.child) await this.stopChild(this.child, 0);
        this.resolveCommand = () => [
          node,
          [
            "-e",
            "process.stdin.resume();console.log(JSON.stringify({ok:process.pid}));setInterval(()=>{},1000);",
          ],
        ];
        return request.call(this, data);
      };
    }, process.execPath);
    const pid = await page.evaluate(() => window.alyp.request("devices"));
    assert.ok(Number.isInteger(pid));
    const blocked = page.waitForEvent("console", {
      predicate: (message) => message.text() === "Blocking renderer",
    });
    page
      .evaluate(() => {
        console.log("Blocking renderer");
        while (true) {}
      })
      .catch(() => {});
    await blocked;
    await close(app);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  },
);
