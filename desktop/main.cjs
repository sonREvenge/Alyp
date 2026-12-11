const {
  app,
  BrowserWindow,
  ipcMain,
  net,
  Notification,
  safeStorage,
  shell,
} = require("electron");
const { readFile } = require("node:fs/promises");
const { mkdirSync, statSync } = require("node:fs");
const path = require("node:path");
const { Engine } = require("./engine.cjs");
const { releaseNotice } = require("./release-notice.cjs");
const releases = releaseNotice(app.getVersion(), (url, options) => net.fetch(url, options));
const { FileBrowser, saveFile, screenshotTypes } = require("./file-browser.cjs");
const { WorkspaceStore } = require("./workspace-store.cjs");
const { palettes, themeOptions } = require("./themes.cjs");
const { playerTag, validGoal, validTag, rosterKey } = require("./roster.cjs");

const args = process.argv.slice(process.defaultApp ? 2 : 1);
const installation = process.platform === "darwin"
  ? path.resolve(path.dirname(process.execPath), "../../..")
  : path.dirname(process.execPath);
const portableRoot = path.join(installation, "Alyp-data");
const portable = app.isPackaged && statSync(portableRoot, { throwIfNoEntry: false })?.isDirectory();
const customUserData = app.commandLine.getSwitchValue("user-data-dir");
if (customUserData) app.setPath("userData", customUserData);
else if (portable) {
  const workspacePath = path.join(portableRoot, "workspace");
  mkdirSync(workspacePath, { recursive: true });
  app.setPath("userData", workspacePath);
  app.setPath("sessionData", workspacePath);
}
const engine = new Engine({
  environment: { ALYP_DESKTOP_STORAGE: portable ? "portable" : "local" },
});
const seenGoals = new Set();
let win;
let files;
let currentProfile;
let botEngine;
let botProfileWrite;
let rendererGone = false;
function workspaceFailure(error) {
  if ([5, 6].includes(error.errcode))
    return Error("Another window is saving this workspace. Try again.");
  if (["EACCES", "EPERM", "EROFS"].includes(error.code))
    return Error("Alyp cannot write to the workspace folder.");
  if (error.code === "ENOSPC" || error.errcode === 13)
    return Error("There is not enough disk space to save the workspace.");
  return error;
}
function reportWorkspaceError(message) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed())
    win.webContents.send("alyp:workspace-error", message);
}
const workspace = new WorkspaceStore(app.getPath("userData"), {
  onError: (error) => reportWorkspaceError("Could not save workspace. " + workspaceFailure(error).message),
});
const option = (name) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : null;
const validRosterRow = (row) =>
  typeof row?.name === "string" &&
  /^[\p{L}\p{N}_ &'’.\-]{1,40}$/u.test(row.name) &&
  /[\p{L}\p{N}]/u.test(row.name) &&
  Number.isSafeInteger(row.trophies) &&
  row.trophies >= 0;
const windowChrome = (light = false) => ({
  color: "#00000000",
  symbolColor: light ? palettes.light.muted : "#e9edf2",
  height: 40,
});
function rosterIssue(roster) {
  if (!Array.isArray(roster) || !roster.length) return "The player response has no brawler roster.";
  const seen = new Set();
  for (const row of roster) {
    if (!validRosterRow(row)) return "The player response contains an invalid brawler. Refresh the roster to try again.";
    const key = rosterKey(row.name);
    if (seen.has(key)) return "The player response contains duplicate brawlers. Refresh the roster to try again.";
    seen.add(key);
  }
  return null;
}
let sessionPushKey = "";
let rosterRequest;
function cancelRosterRequest() {
  rosterRequest?.abort(new Error("Roster request superseded."));
  rosterRequest = null;
}
function canProtectKey() {
  return safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
}
function protectKey(token) {
  return "encrypted:" + safeStorage.encryptString(token).toString("base64");
}
function readPushKey(stored) {
  if (sessionPushKey) return sessionPushKey;
  if (!stored?.startsWith("encrypted:")) return stored;
  return decryptKey(stored, "Brawl Stars API key");
}
function decryptKey(stored, label) {
  try {
    return safeStorage.decryptString(Buffer.from(stored.slice(10), "base64"));
  } catch {
    throw Error(`Enter your ${label} again to use it on this computer.`);
  }
}
function pushSettings(saved) {
  let snapshot = null;
  try {
    const cached = JSON.parse(saved.pushRoster || "null");
    if (validTag(cached?.tag) && !rosterIssue(cached.roster))
      snapshot = {
        tag: cached.tag,
        name: typeof cached.name === "string" ? cached.name : "",
        roster: cached.roster,
        fetchedAt:
          typeof cached.fetchedAt === "string" &&
          Number.isFinite(Date.parse(cached.fetchedAt))
            ? cached.fetchedAt
            : null,
      };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const goal = Number(saved.pushGoal);
  return {
    tag: saved.pushTag ? "#" + saved.pushTag : "",
    goal: validGoal(goal) ? goal : 0,
    order: saved.pushOrder || "highest",
    hasKey: Boolean(sessionPushKey || saved.pushKey),
    snapshot,
  };
}
async function fetchPlayer(tag, token, signal) {
  const deadline = AbortSignal.timeout(10000);
  const timeoutMessage = "Brawl Stars took too long to respond. Try again.";
  const response = await fetch(
    "https://api.brawlstars.com/v1/players/" + encodeURIComponent("#" + tag),
    {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.any([signal, deadline]),
    },
  ).catch(() => {
    signal.throwIfAborted();
    throw Error(deadline.aborted ? timeoutMessage : "Could not reach the Brawl Stars API. Try again.");
  });
  signal.throwIfAborted();
  if (response.status === 401 || response.status === 403)
    throw Error("Brawl Stars rejected the API key. Check the key and its allowed IP address.");
  if (response.status === 404) throw Error("Player tag not found.");
  if (response.status === 429)
    throw Error("Brawl Stars API rate limit reached. Try again shortly.");
  if (!response.ok) throw Error("The Brawl Stars API is unavailable.");
  try {
    return await response.json();
  } catch {
    signal.throwIfAborted();
    throw Error(deadline.aborted ? timeoutMessage : "The player response could not be read. Refresh the roster to try again.");
  }
}
async function calibration(file) {
  if (!file) return null;
  const type = screenshotTypes.get(path.extname(file).slice(1).toLowerCase()) ?? "application/octet-stream";
  const content = await readFile(file);
  return {
    name: path.basename(file),
    url: `data:${type};base64,${content.toString("base64")}`,
  };
}
async function dispatch(cmd, data) {
  switch (cmd) {
    case "checkRelease":
      return releases.check();
    case "openRelease": {
      const url = releases.url();
      if (url) await shell.openExternal(url);
      return;
    }
    case "init": {
      const saved = await workspace.read(
        "profile", "name", "displayName", "theme", "sidebarDancer", "device", "deviceAddress", "pushKey", "pushRoster",
      ).catch((error) => {
        throw workspaceFailure(error);
      });
      if (saved.pushKey && !saved.pushKey.startsWith("encrypted:") && canProtectKey()) {
        workspace.stage({ pushKey: protectKey(saved.pushKey) });
        await workspace.flush();
      }
      const file = option("--config");
      const roster = pushSettings(saved).snapshot;
      return {
        profile: file ? await readFile(file, "utf8") : (saved.profile ?? null),
        name: file ? path.basename(file) : (saved.name ?? "Restored workspace"),
        displayName: saved.displayName ?? "",
        calibration: await calibration(option("--image")),
        theme: saved.theme ?? "dark",
        sidebarDancer: saved.sidebarDancer !== "0",
        minimized: win.isMinimized(),
        device: saved.device ?? "",
        deviceAddress: saved.deviceAddress ?? "",
        roster: roster?.roster ?? null,
        rosterTag: roster?.tag ?? null,
      };
    }
    case "saveDisplayName": {
      const displayName =
        typeof data.displayName === "string" ? data.displayName.trim() : "";
      if (!displayName) throw Error("Enter your name.");
      try {
        workspace.stage({ displayName });
        await workspace.flush();
      } catch (error) {
        throw workspaceFailure(error);
      }
      return displayName;
    }
    case "setSidebarDancer":
      if (typeof data.enabled !== "boolean") throw Error("Invalid sidebar preference");
      workspace.stage({ sidebarDancer: data.enabled ? "1" : "0" });
      await workspace.flush();
      return data.enabled;
    case "theme": {
      if (
        !themeOptions.includes(data.preference) ||
        !Object.hasOwn(palettes, data.resolved) ||
        (data.preference === "system"
          ? !["light", "dark"].includes(data.resolved)
          : data.preference !== data.resolved)
      )
        throw Error("Unknown theme");
      workspace.stage({ theme: data.preference });
      return true;
    }
    case "windowChrome":
      if (process.platform !== "darwin")
        win.setTitleBarOverlay(windowChrome(data.light === true));
      return true;
    case "rememberDevice": {
      const patch = {};
      for (const field of ["device", "deviceAddress"])
        if (typeof data[field] === "string" && data[field].length <= 512)
          patch[field] = data[field];
      workspace.stage(patch);
      return true;
    }
    case "integrationSettings": {
      const saved = await workspace.read(
        "discordOwner", "discordGuild", "discordToken", "discordGoalAlerts", "discordFailureAlerts", "discordReportMinutes",
        "telegramOwner", "telegramToken", "telegramGoalAlerts", "telegramFailureAlerts", "telegramReportMinutes",
      );
      return {
        canSaveToken: canProtectKey(),
        discord: {
          hasToken: Boolean(saved.discordToken),
          owner: saved.discordOwner ?? "",
          guild: saved.discordGuild ?? "",
          goal_alerts: saved.discordGoalAlerts === "1",
          failure_alerts: saved.discordFailureAlerts === "1",
          report_minutes: Number(saved.discordReportMinutes) || 0,
        },
        telegram: {
          hasToken: Boolean(saved.telegramToken),
          owner: saved.telegramOwner ?? "",
          goal_alerts: saved.telegramGoalAlerts === "1",
          failure_alerts: saved.telegramFailureAlerts === "1",
          report_minutes: Number(saved.telegramReportMinutes) || 0,
        },
      };
    }
    case "saveBotToken":
    case "forgetBotToken":
    case "botStart": {
      const { platform } = data;
      if (!["discord", "telegram"].includes(platform))
        throw Error("Unknown bot platform.");
      const field = platform + "Token";
      if (cmd === "botStart") {
        const config = { ...data.config };
        if (!config.token) {
          const stored = (await workspace.read(field))[field];
          if (!stored?.startsWith("encrypted:")) throw Error("Enter a bot token.");
          config.token = decryptKey(stored, "bot token");
        }
        const started = engine.request({ ...data, profile: currentProfile ?? data.profile, config, cmd });
        if (botEngine !== engine.child) botProfileWrite = undefined;
        botEngine = engine.child;
        return started;
      }
      let encrypted = "";
      if (cmd === "saveBotToken") {
        if (!canProtectKey()) throw Error("Secure token storage is unavailable.");
        if (typeof data.token !== "string" || !/^[A-Za-z0-9_:.\-]{1,256}$/.test(data.token) ||
          (platform === "telegram" && !/^\d+:[A-Za-z0-9_-]+$/.test(data.token)))
          throw Error("Enter a valid bot token.");
        encrypted = protectKey(data.token);
      }
      workspace.stage({ [field]: encrypted }, { force: true });
      await workspace.flush();
      return true;
    }
    case "saveIntegrationSetting": {
      const { platform, field, value } = data;
      if (!["discord", "telegram"].includes(platform))
        throw Error("Unknown bot platform.");
      const fields = {
        owner: "Owner",
        ...(platform === "discord" ? { guild: "Guild" } : {}),
        goal_alerts: "GoalAlerts",
        failure_alerts: "FailureAlerts",
        report_minutes: "ReportMinutes",
      };
      if (!Object.hasOwn(fields, field)) throw Error("Unknown bot setting.");
      let stored;
      if (field.endsWith("_alerts") && typeof value === "boolean")
        stored = value ? "1" : "0";
      else if (field === "report_minutes" && [0, 5, 15, 30, 60].includes(value))
        stored = String(value);
      else if (
        (field === "owner" || field === "guild") &&
        typeof value === "string" &&
        /^(?:[1-9][0-9]{0,19})?$/.test(value)
      )
        stored = value;
      if (stored !== undefined)
        workspace.stage({ [platform + fields[field]]: stored });
      return true;
    }
    case "pushSettings":
      return pushSettings(await workspace.read("pushTag", "pushGoal", "pushOrder", "pushKey", "pushRoster"));
    case "cachedRoster": {
      const tag = playerTag(data.tag);
      if (!validTag(tag)) return null;
      const raw = await workspace.readRoster(tag);
      const snapshot = pushSettings(raw ? { pushRoster: raw } : await workspace.read("pushRoster")).snapshot;
      return snapshot?.tag === tag ? snapshot : null;
    }
    case "savePushSettings": {
      const patch = {};
      const tag = playerTag(data.tag);
      if (validTag(tag) || data.tag === "") patch.pushTag = tag;
      if (data.goal === 0 || validGoal(data.goal)) patch.pushGoal = String(data.goal);
      if (["highest", "lowest", "name"].includes(data.order))
        patch.pushOrder = data.order;
      if (Object.hasOwn(data, "tag") || Object.hasOwn(data, "goal")) cancelRosterRequest();
      workspace.stage(patch);
      return true;
    }
    case "forgetPushKey":
      cancelRosterRequest();
      sessionPushKey = "";
      workspace.stage({ pushKey: "" }, { force: true });
      await workspace.flush();
      return true;
    case "pushPreview": {
      cancelRosterRequest();
      const request = new AbortController();
      rosterRequest = request;
      const { signal } = request;
      const { goal } = data;
      const tag = playerTag(data.tag);
      try {
        if (!validTag(tag)) throw Error("Enter a valid player tag.");
        if (goal !== undefined && !validGoal(goal)) throw Error("Enter a positive trophy goal.");
        const token = data.token || readPushKey((await workspace.read("pushKey")).pushKey);
        signal.throwIfAborted();
        if (typeof token !== "string" || !/^[A-Za-z0-9._-]{1,4096}$/.test(token))
          throw Error("Enter a valid Brawl Stars API key.");
        const player = await fetchPlayer(tag, token, signal);
        signal.throwIfAborted();
        if (!playerTag(player?.tag)) throw Error("The player response is missing its tag.");
        if (playerTag(player.tag) !== tag)
          throw Error("The Brawl Stars API returned a different player.");
        const issue = rosterIssue(player?.brawlers);
        if (issue) throw Error(issue);
        const roster = player.brawlers
          .sort((a, b) => b.trophies - a.trophies || a.name.localeCompare(b.name))
          .map(({ name, trophies, power }) => ({
            name: name.trim(),
            trophies,
            power: Number.isInteger(power) && power > 0 ? power : null,
          }));
        const snapshot = {
          tag,
          name: typeof player.name === "string" ? player.name.slice(0, 80) : "",
          roster,
          fetchedAt: new Date().toISOString(),
        };
        const persistentKey = data.token && canProtectKey() ? protectKey(token) : "";
        workspace.stage({
          pushTag: tag,
          ...(goal !== undefined ? { pushGoal: String(goal) } : {}),
          pushRoster: JSON.stringify(snapshot),
          ...(data.token ? { pushKey: persistentKey } : {}),
        });
        await workspace.flush();
        if (data.token && !signal.aborted) sessionPushKey = persistentKey ? "" : token;
        signal.throwIfAborted();
        return snapshot;
      } finally {
        if (rosterRequest === request) rosterRequest = null;
      }
    }
    case "remember":
    case "saveProfile":
      workspace.stage({ profile: data.profile, name: data.name });
      currentProfile = data.profile;
      if (botEngine && botEngine === engine.child && botProfileWrite?.profile !== currentProfile) {
        const child = botEngine;
        const write = { profile: currentProfile };
        botProfileWrite = write;
        write.delivery = engine.request({ cmd: "botProfile", profile: currentProfile }).catch(() => {
          if (botProfileWrite !== write) return;
          botProfileWrite = undefined;
          if (child === engine.child)
            reportWorkspaceError("The bot could not update its queue. Save the profile to retry.");
        });
      }
      if (cmd === "saveProfile") {
        await workspace.flush().catch((error) => { throw workspaceFailure(error); });
      } else await botProfileWrite?.delivery;
      return true;
    case "closeReady":
      return closeReady(data.workspace);
    case "discardAndClose":
      setImmediate(() => finishClose(true));
      return true;
    case "fileOptions": {
      const saved = await workspace.read("fileDirectory").catch(() => ({}));
      return files.options(data.command, saved.fileDirectory);
    }
    case "fileList":
      return files.list(data.directory, data.kind, data.base);
    case "fileCreate":
      return files.create(data.directory, data.name);
    case "fileResolve": {
      const result = await files.resolve(
        data.directory,
        data.name,
        data.kind,
        data.mode,
      );
      if (result.path)
        workspace.stage({ fileDirectory: path.dirname(result.path) });
      return result;
    }
    case "openProfile": {
      const file = data.path;
      return file
        ? { name: path.basename(file), profile: await readFile(file, "utf8") }
        : null;
    }
    case "loadQueue": {
      if (!data.path) return null;
      if (path.extname(data.path).toLowerCase() === ".json")
        return {
          queue: await engine.request({
            cmd: "importPylaQueue",
            path: data.path,
          }),
        };
      return {
        name: path.basename(data.path),
        profile: await readFile(data.path, "utf8"),
      };
    }
    case "image":
      return calibration(data.path);
    case "calibrate":
    case "save": {
      const file = (cmd === "calibrate" && option("--output")) || data.path;
      if (cmd === "save" && !file) return null;
      const profile = await engine.request({
        cmd,
        path: file,
        profile: data.profile,
        points: data.points,
      });
      if (!file) {
        await dispatch("saveProfile", { profile, name: data.name });
        return { name: data.name, profile };
      }
      if (cmd === "calibrate" && option("--output"))
        setImmediate(() => win.close());
      return { name: path.basename(file), profile };
    }
    case "export": {
      if (!data.path) return false;
      await saveFile(data.path, Buffer.from(data.jpeg, "base64"));
      return true;
    }
    case "exportHistory":
    case "importPylaStyle":
    case "importPylaHistory":
    case "exportLogs": {
      if (!data.path) return false;
      return engine.request({ cmd, path: data.path });
    }
    case "workspaceFolder":
    case "historyFolder":
    case "recordingsFolder": {
      const directory =
        cmd === "workspaceFolder"
          ? app.getPath("userData")
          : await engine.request({
              cmd:
                cmd === "historyFolder"
                  ? "dataDirectory"
                  : "recordingsDirectory",
            });
      const error = await shell.openPath(directory);
      if (error) throw Error(error);
      return true;
    }
    case "inferenceDevices":
      return engine.inferenceDevices();
    case "devices":
    case "connect":
    case "historyPage":
    case "events":
    case "trophyHistory":
    case "bots":
    case "botStop":
    case "start":
    case "stop":
    case "pause":
    case "confirmSelection":
      return engine.request({ ...data, cmd });
    case "state": {
      const status = await engine.request({ ...data, cmd });
      if (status.notify_goals && Notification.isSupported()) {
        for (const goal of status.goals ?? []) {
          if (seenGoals.has(goal.id)) continue;
          seenGoals.add(goal.id);
          if (seenGoals.size > 256)
            seenGoals.delete(seenGoals.values().next().value);
          try {
            new Notification({
              title: "Goal reached",
              body: `${goal.brawler || "Current brawler"} reached ${goal.target} ${goal.metric}`,
            }).show();
          } catch {
            continue;
          }
        }
      }
      return status;
    }
    default:
      throw Error("Unknown command");
  }
}
app.whenReady().then(() => {
  if (process.platform === "win32") app.setAppUserModelId("Alyp.Desktop");
  files = new FileBrowser([
    { name: "Home", path: app.getPath("home") },
    { name: "Desktop", path: app.getPath("desktop") },
    { name: "Documents", path: app.getPath("documents") },
    { name: "Downloads", path: app.getPath("downloads") },
  ]);
  win = new BrowserWindow({
    icon: process.platform === "darwin" ? undefined : path.join(__dirname, "icon.ico"),
    width: 1180,
    height: 780,
    minWidth: 780,
    minHeight: 540,
    title: "Alyp",
    backgroundColor: "#000000",
    show: false,
    titleBarStyle: process.platform === "darwin" ? "default" : "hidden",
    titleBarOverlay: process.platform === "darwin" ? false : windowChrome(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (process.platform !== "darwin") win.removeMenu();
  win.on("minimize", () => win.webContents.send("alyp:minimized", true));
  win.on("restore", () => win.webContents.send("alyp:minimized", false));
  win.webContents.on("render-process-gone", () => {
    rendererGone = true;
    if (closing) finishClose(false, true);
  });
  win.webContents.on("did-finish-load", () => {
    rendererGone = false;
  });
  win.on("close", (event) => {
    if (drained) return;
    event.preventDefault();
    requestClose();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  ipcMain.handle("alyp", (event, cmd, data) => {
    if (event.senderFrame !== win.webContents.mainFrame)
      throw Error("Unknown window");
    return dispatch(cmd, data);
  });
  win.once("ready-to-show", () => win.show());
  win.loadFile(path.join(__dirname, "out/index.html"));
});
let drained = false,
  closing = false,
  finishing = false,
  closeTimer;
function requestClose() {
  if (closing || finishing) return;
  closing = true;
  if (
    win &&
    !win.isDestroyed() &&
    !win.webContents.isDestroyed() &&
    !rendererGone
  ) {
    closeTimer = setTimeout(() => finishClose(false, true), 2000);
    try {
      win.webContents.send("alyp:closing");
    } catch (error) {
      console.error(
        "Could not ask the window to close:",
        error.message || error,
      );
      finishClose(false, true);
    }
  } else finishClose(false, true);
}
async function closeReady(snapshot) {
  if (finishing || drained) return true;
  clearTimeout(closeTimer);
  closing = true;
  try {
    if (snapshot)
      workspace.stage({ profile: snapshot.profile, name: snapshot.name });
    await workspace.flush();
  } catch (error) {
    closing = false;
    throw workspaceFailure(error);
  }
  setImmediate(() => finishClose(false));
  return true;
}
async function finishClose(discard, fast = false) {
  if (finishing) return;
  finishing = true;
  clearTimeout(closeTimer);
  cancelRosterRequest();
  if (win && !win.isDestroyed()) {
    if (fast) win.destroy();
    else win.hide();
  }
  const [saved, stopped] = await Promise.allSettled([
    workspace.close({ discard }),
    engine.close({ grace: fast ? 2000 : undefined }),
  ]);
  if (saved.status === "rejected")
    console.error("Workspace could not be saved:", saved.reason);
  if (stopped.status === "rejected")
    console.error("Engine could not be stopped:", stopped.reason);
  drained = true;
  app.exit(0);
}
app.on("before-quit", (event) => {
  if (drained) return;
  event.preventDefault();
  requestClose();
});
app.on("window-all-closed", requestClose);
