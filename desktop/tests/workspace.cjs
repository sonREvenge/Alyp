const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, writeFile, rm } = require("node:fs/promises");
const { DatabaseSync } = require("node:sqlite");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { parse } = require("smol-toml");

function readWorkspaceProfile(folder) {
  const db = new DatabaseSync(path.join(folder, "workspace.sqlite3"), { readOnly: true, timeout: 5000 });
  try {
    return parse(db.prepare("SELECT value FROM workspace WHERE key = 'profile'").get().value);
  } finally {
    db.close();
  }
}

async function pickFile(page, title, file, replace = false) {
  const dialog = page.getByRole("dialog", { name: title, exact: true });
  await dialog.locator('[role="listbox"][aria-busy="false"]').waitFor();
  await dialog.getByLabel("File name", { exact: true }).fill(file);
  if (process.env.ALYP_TEST_SCREENSHOT)
    await page.screenshot({
      path: process.env.ALYP_TEST_SCREENSHOT.replace(
        /\.png$/,
        "-file-picker.png",
      ),
    });
  await dialog.getByRole("button", { name: /^(Open|Save)$/ }).click();
  if (replace) {
    await dialog
      .getByText("This file already exists. Replace it?", { exact: true })
      .waitFor();
    await dialog
      .getByRole("button", { name: "Replace file", exact: true })
      .click();
  }
  await dialog.waitFor({ state: "detached" });
  await page.locator('.shell[aria-busy="false"]').waitFor();
}
async function selectOption(page, name, option) {
  await page.getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

function controlContrast(element) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  function paint(color) {
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
  }
  function luminance() {
    return context.getImageData(0, 0, 1, 1).data.slice(0, 3).reduce((sum, byte, index) => {
      const channel = byte / 255;
      const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0) + 0.05;
  }
  const layers = [];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    layers.unshift(getComputedStyle(parent).backgroundColor);
  }
  paint("white");
  layers.forEach(paint);
  const outside = context.getImageData(0, 0, 1, 1);
  const background = luminance();
  const style = getComputedStyle(element);
  paint(style.backgroundColor);
  const interior = luminance();
  if (style.backgroundClip === "padding-box") context.putImageData(outside, 0, 0);
  paint(style.borderTopColor);
  const boundary = luminance();
  context.putImageData(outside, 0, 0);
  paint(style.outlineColor);
  const outline = luminance();
  const contrast = (first, second) => Math.max(first / second, second / first);
  return {
    border: Math.min(contrast(boundary, background), contrast(boundary, interior)),
    focus: style.outlineStyle === "solid" && parseFloat(style.outlineWidth) >= 2
      ? contrast(outline, background) : 0,
  };
}

test(
  "desktop profiles, calibration and live diagnostics",
  { timeout: 120000 },
  async (t) => {
    const root = path.resolve(__dirname, "..");
    const folder = await mkdtemp(path.join(os.tmpdir(), "alyp-workspace-"));
    t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const env = { ...process.env };
    await writeFile(
      path.join(folder, "workspace.json"),
      JSON.stringify({ fileDirectory: folder, displayName: "Alex" }),
    );
    delete env.ELECTRON_RUN_AS_NODE;
    env.LOCALAPPDATA = folder;
    env.APPDATA = folder;
    env.XDG_DATA_HOME = folder;
    const data = path.join(folder, "Alyp");
    await mkdir(data);
    const openHistory = () => new DatabaseSync(path.join(data, "matches.sqlite3"), { timeout: 5000 });
    const history = openHistory();
    history.exec(`
      CREATE TABLE matches (id INTEGER PRIMARY KEY, ended TEXT, brawler TEXT, outcome TEXT, seconds REAL, mode TEXT);
      INSERT INTO matches VALUES (1, '2026-01-01T12:00:00Z', 'Shelly', 'rank-1', 60, 'play');
      INSERT INTO matches VALUES (2, '2026-01-01T13:00:00Z', 'Nita', 'loss', 120, 'observe');
      ALTER TABLE matches ADD COLUMN run TEXT;
      UPDATE matches SET run='fixture-run' WHERE id=1;
      CREATE TABLE match_trophies (match_id INTEGER PRIMARY KEY, trophies_before INTEGER NOT NULL, trophies_after INTEGER);
      CREATE TABLE session_events (id INTEGER PRIMARY KEY, run TEXT, recorded TEXT, serial TEXT, mode TEXT, level TEXT, message TEXT);
      INSERT INTO session_events VALUES (1, 'previous', '2026-01-01T12:00:00Z', 'test-device', 'play', 'info', 'Previous session started');
      INSERT INTO session_events VALUES (2, 'previous', '2026-01-01T13:00:00Z', 'test-device', 'play', 'error', 'Previous capture failed');
    `);
    history.close();
    const app = await _electron.launch({
      executablePath: process.env.ALYP_TEST_EXE || require("electron"),
      args: [
        ...(process.env.ALYP_TEST_EXE ? ["desktop"] : [root, "desktop"]),
        "--user-data-dir=" + folder,
      ],
      env,
    });
    try {
      const page = await app.firstWindow();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await app.evaluate(({ ipcMain }) => {
        const dispatch = ipcMain._invokeHandlers.get("alyp");
        ipcMain.removeHandler("alyp");
        ipcMain.handle("alyp", (event, command, args) =>
          command === "devices" ? {} : dispatch(event, command, args));
      });
      await page.reload();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.getByRole("heading", { name: /, Alex$/ }).waitFor();
      await page.getByRole("heading", { name: "Brawler queue" }).waitFor();
      await page.getByText("Current in-game brawler", { exact: true }).waitFor();
      const gameMode = page.getByRole("combobox", { name: "Game mode", exact: true });
      assert.equal(await gameMode.textContent(), "Automatic");
      assert.equal(
        await gameMode.evaluate((control) =>
          Boolean(control.closest(".bot-actions")?.querySelector(".start-session"))),
        true,
      );
      for (const mode of ["Brawl Ball", "Solo Showdown", "Duo Showdown", "Trio Showdown"]) {
        await selectOption(page, "Game mode", mode);
        assert.equal(await gameMode.textContent(), mode);
      }
      assert.equal(
        await page.evaluate(() => {
          const title = document.querySelector(".dashboard h1");
          const tile = document.querySelector(".queue-tile");
          return (
            title.getBoundingClientRect().left -
            tile.getBoundingClientRect().left
          );
        }),
        0,
      );
      assert.equal(
        await page.getByText("Game profile", { exact: true }).count(),
        0,
      );
      assert.ok(
        await page.locator(".dashboard-banner img").evaluate(async (image) => {
          const compact = matchMedia("(max-width: 1440px) and (max-height: 798px) and (max-resolution: 1dppx)").matches;
          const fullHd = matchMedia("(max-width: 1920px) and (max-height: 1080px) and (max-resolution: 1dppx)").matches;
          const file = `wallpapers/${compact ? "compact/" : fullHd ? "full-hd/" : ""}dark.webp`;
          await image.decode();
          return image.currentSrc.endsWith("/" + file) && image.naturalWidth > 0;
        }),
      );
      const screen = await page.context().newCDPSession(page);
      try {
        for (const [width, height, deviceScaleFactor, file, pixels] of [
          [1180, 780, 1, "compact/dark.webp", 1440],
          [1181, 780, 2, "dark.webp", 2912],
          [1920, 1080, 1, "full-hd/dark.webp", 1920],
          [1921, 1080, 1, "dark.webp", 2912],
        ]) {
          await screen.send("Emulation.setDeviceMetricsOverride", {
            width, height, deviceScaleFactor, mobile: false,
          });
          await page.waitForFunction(async ([file, pixels]) => {
            const url = new URL("wallpapers/" + file, document.baseURI).href;
            const image = document.querySelector(".dashboard-banner img");
            if (image.currentSrc !== url) return false;
            await image.decode();
            const art = image.getBoundingClientRect();
            const banner = image.closest(".dashboard-banner").getBoundingClientRect();
            return image.naturalWidth === pixels && art.top >= banner.top - 1 &&
              art.bottom <= banner.bottom + 1 && art.left >= banner.left - 1 &&
              art.right <= banner.right + 1 &&
              Math.abs(art.width - art.height * image.naturalWidth / image.naturalHeight) < 1;
          }, [file, pixels]);
        }
      } finally {
        await screen.send("Emulation.clearDeviceMetricsOverride");
        await screen.detach();
      }
      assert.equal(
        await page
          .getByRole("button", { name: /Dashboard/ })
          .getAttribute("aria-current"),
        "page",
      );
      const deviceTrigger = page.getByRole("combobox", {
        name: "Select Android device",
      });
      const devicePopup = page.getByRole("dialog", {
        name: "Connect by address",
      });
      await deviceTrigger.click();
      await page.getByRole("option", { name: "Add by address" }).click();
      await devicePopup.waitFor();
      const addressInput = devicePopup.getByRole("textbox", {
        name: "ADB address",
      });
      assert.equal(
        await addressInput.evaluate(
          (element) => getComputedStyle(element).textAlign,
        ),
        "center",
      );
      await page.keyboard.press("Escape");
      await devicePopup.waitFor({ state: "detached" });
      assert.equal(
        await deviceTrigger.evaluate(
          (element) => element === document.activeElement,
        ),
        true,
      );
      assert.equal(
        await page.getByRole("button", { name: "Sort queue" }).count(),
        0,
      );
      await page.getByRole("button", { name: "History", exact: true }).click();
      await app.evaluate(({ ipcMain }) => {
        const dispatch = ipcMain._invokeHandlers.get("alyp");
        const started = new Promise((resolve) => {
          globalThis.releaseTrophyRequest = resolve;
        });
        ipcMain.removeHandler("alyp");
        ipcMain.handle("alyp", async (event, command, args) => {
          if (command === "trophyHistory") await started;
          if (command === "events" && args.search === "failed query") throw Error("Could not read events");
          if (command === "bots") {
            globalThis.botStatusReads = (globalThis.botStatusReads ?? 0) + 1;
            if (globalThis.botStatusReads === 1) return { telegram: "Connecting" };
          }
          return dispatch(event, command, args);
        });
      });
      await page
        .getByRole("button", { name: "Trophy history", exact: true })
        .click();
      const chart = page.getByRole("dialog", { name: "Trophy history" });
      const loading = chart.getByText("Loading trophy history…");
      await loading.waitFor();
      assert.ok(
        await loading.evaluate((label) => {
          const text = label.getBoundingClientRect();
          const plot = label.closest(".trophy-plot").getBoundingClientRect();
          return (
            Math.abs(text.x + text.width / 2 - plot.x - plot.width / 2) < 2 &&
            Math.abs(text.y + text.height / 2 - plot.y - plot.height / 2) < 2
          );
        }),
      );
      const chartHistory = openHistory();
      try {
        chartHistory.exec(`
          INSERT INTO matches(id,ended,run,brawler,outcome) VALUES
            (10000,'2026-01-01T12:00:00Z','fixture-run','Shelly','loss'),
            (10001,'2026-01-01T12:01:00Z','another-run','Shelly','win');
          INSERT INTO matches(id,ended,run,brawler,outcome) VALUES
            (10124,'2026-01-02T12:00:00Z','another-run','Ziggy','trio-rank-3'),
            (10125,'2026-01-02T12:01:00Z','another-run','Ziggy','rank-1');
          INSERT INTO match_trophies VALUES (10000,500,493),(10001,493,501),(10124,555,555),(10125,555,555);
          WITH RECURSIVE points(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM points WHERE i<120)
          INSERT INTO matches(id,ended,run,brawler,outcome)
          SELECT i+10002,'2026-01-03','archive','Willow','win' FROM points;
          INSERT INTO match_trophies
          SELECT id, id-10002, id-10002 FROM matches WHERE id BETWEEN 10002 AND 10122;
        `);
      } finally {
        chartHistory.close();
      }
      await app.evaluate(() => globalThis.releaseTrophyRequest());
      await chart.getByRole("heading", { name: "501 latest trophies", exact: true }).waitFor();
      const readingsChart = chart.getByRole("group", { name: /^Trophy chart/ });
      assert.match(
        await readingsChart.locator(".chart-series").getAttribute("d"),
        /,.* /,
      );
      assert.ok(
        await readingsChart.evaluate((element) => {
          const plot = element.closest(".trophy-plot").getBoundingClientRect();
          return [...element.querySelectorAll("svg text")].every(
            (label) => label.getBoundingClientRect().bottom <= plot.bottom,
          );
        }),
      );
      await readingsChart.press("Home");
      await chart
        .locator("output")
        .getByText("493 trophies", { exact: true })
        .waitFor();
      await readingsChart.press("ArrowRight");
      await chart
        .locator("output")
        .getByText("501 trophies", { exact: true })
        .waitFor();
      assert.deepEqual(
        await chart.locator("tbody td:nth-child(2)").allTextContents(),
        ["501", "493"],
      );
      await selectOption(page, "Brawler trophy history", "Ziggy");
      await chart.getByRole("heading", { name: "555 latest trophies", exact: true }).waitFor();
      const markers = readingsChart.locator(".chart-point");
      assert.deepEqual(await markers.evaluateAll(points => points.map(point => point.dataset.result)), ["draw", "win"]);
      assert.ok(await markers.evaluateAll(points => points.every(point =>
        point.cy.baseVal.value === point.ownerSVGElement.viewBox.baseVal.height / 2)));
      await readingsChart.press("Home");
      await chart.locator("output").getByText("Rank 3 (draw)", { exact: true }).waitFor();
      await selectOption(page, "Brawler trophy history", "Willow");
      await chart.getByRole("heading", { name: "120 latest trophies", exact: true }).waitFor();
      assert.equal(await chart.locator(".chart-point").count(), 0);
      const scroller = chart.locator(".trophy-chart-scroll");
      const visiblePlot = await scroller.boundingBox();
      await page.mouse.move(visiblePlot.x + visiblePlot.width / 2, visiblePlot.y + 70);
      const tooltipValue = chart.locator(".chart-tooltip strong");
      const hovered = await tooltipValue.textContent();
      await page.mouse.move(visiblePlot.x + visiblePlot.width * 0.75, visiblePlot.y + 70);
      await page.waitForFunction(previous => {
        const label = document.querySelector(".chart-tooltip strong");
        return label && label.textContent !== previous;
      }, hovered);
      await readingsChart.press("Home");
      await chart.locator("output").getByText("1 trophy", { exact: true }).waitFor();
      assert.equal(await scroller.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
      await readingsChart.press("End");
      await chart.locator("output").getByText("120 trophies", { exact: true }).waitFor();
      await chart.getByRole("button", { name: "Older matches" }).click();
      await chart.locator("tbody td:nth-child(2)").filter({ hasText: /^0$/ }).waitFor();
      assert.equal(await chart.locator("tbody tr").count(), 1);
      await chart.getByText("One match with a trophy result.").waitFor();
      assert.ok(await chart.getByRole("button", { name: "Older matches" }).isDisabled());
      const liveHistory = openHistory();
      try {
        liveHistory.exec(`
          INSERT INTO matches(id,ended,run,brawler,outcome) VALUES(10123,'2026-01-04','archive','Willow','win');
          INSERT INTO match_trophies VALUES(10123,120,135);
        `);
      } finally {
        liveHistory.close();
      }
      await chart.getByRole("button", { name: "Newer matches" }).click();
      await chart.getByRole("heading", { name: "120 latest trophies", exact: true }).waitFor();
      assert.equal(await chart.locator("tbody tr").count(), 120);
      assert.ok(await chart.getByRole("button", { name: "Newer matches" }).isDisabled());
      assert.equal(await chart.getByRole("cell", { name: "135", exact: true }).count(), 0);
      await page.keyboard.press("Escape");
      await chart.waitFor({ state: "detached" });
      const cleanupChart = openHistory();
      try {
        cleanupChart.exec("DELETE FROM match_trophies WHERE match_id >= 10000; DELETE FROM matches WHERE id >= 10000;");
      } finally {
        cleanupChart.close();
      }
      await page.getByRole("button", { name: "Sessions", exact: true }).click();
      await page.getByText("Records without a session ID").waitFor();
      await page.getByRole("cell", { name: "1m", exact: true }).waitFor();
      await page
        .getByRole("button", { name: /^Dashboard\b/ })
        .click();
      assert.equal(await page.locator("html").getAttribute("lang"), "en");
      assert.equal(await page.locator(".details").count(), 0);
      assert.equal(
        await page.getByText("New session", { exact: true }).count(),
        0,
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Start", exact: true })
          .isDisabled(),
        true,
      );
      if (process.env.ALYP_TEST_SCREENSHOT)
        await page.screenshot({ path: process.env.ALYP_TEST_SCREENSHOT });
      const image = path.join(folder, "capture.png");
      await page.screenshot({
        path: image,
        clip: { x: 0, y: 0, width: 500, height: 280 },
      });
      const output = path.join(folder, "profile.toml");
      await app.evaluate(({ dialog }) => {
        dialog.showOpenDialog = dialog.showSaveDialog = () => {
          throw Error("Native file dialogs must not be used");
        };
      });
      await page
        .getByRole("navigation", { name: "Workspace", exact: true }).getByRole("button", { name: "Brawlers", exact: true })
        .click();
      await page.getByRole("button", { name: "TOML source" }).click();
      const editor = page.getByRole("textbox", { name: "TOML source" });
      const original = await editor.inputValue();
      await editor.fill('queue = "incorrect"');
      await page.getByRole("button", { name: "Brawler queue" }).click();
      await page.getByRole("alert").waitFor();
      await page.getByRole("button", { name: /Dashboard/ }).click();
      await page
        .getByRole("button", { name: "Edit TOML source", exact: true })
        .click();
      assert.equal(
        await editor.evaluate((element) => element === document.activeElement),
        true,
      );
      assert.equal(await editor.getAttribute("aria-invalid"), "true");
      for (const invalid of ['trophy_region = "wrong"', 'trophy_region = [0.5, 0, 0.4, 1]']) {
        await editor.fill(invalid);
        await page.getByText(/^Trophy counter region needs/).waitFor();
        assert.equal(await editor.getAttribute("aria-invalid"), "true");
      }
      await editor.fill("[[queue]]\nbrawler = 42");
      await page.getByRole("button", { name: "Brawler queue" }).click();
      await page.getByRole("alert").waitFor();
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Edit TOML source", exact: true })
        .click();
      assert.equal(
        await editor.evaluate((element) => element === document.activeElement),
        true,
      );
      await editor.fill('[[queue]]\nbrawler = "Shelly"\nwins = -1');
      await page
        .getByText("Queue entry 1: wins must be a nonnegative whole number.", {
          exact: true,
        })
        .waitFor();
      await editor.fill(original);
      await page.getByRole("button", { name: "Brawler queue" }).click();
      const catalog = page.getByRole("region", { name: "Brawler catalog" });
      assert.equal(await catalog.getAttribute("data-overflow-end"), "true");
      await catalog.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await page.waitForFunction(
        () =>
          document.querySelector(".catalog-viewport").dataset.overflowEnd ===
          "false",
      );
      assert.equal(await catalog.getAttribute("data-overflow-start"), "true");
      await page.keyboard.press("ControlOrMeta+f");
      const catalogSearch = page.getByRole("searchbox", { name: "Search brawlers" });
      assert.ok(await catalogSearch.evaluate(input => input === document.activeElement));
      await catalogSearch.fill("Shelly");
      assert.equal(await page.locator(".brawler-catalog button").count(), 1);
      assert.equal(
        await catalog.evaluate(
          (element) => getComputedStyle(element).maskImage,
        ),
        "none",
      );
      await page
        .getByRole("button", { name: "Select Shelly", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Add to queue", exact: true })
        .click();
      const matches = page.getByRole("spinbutton", { name: "Matches", exact: true });
      const addBrawler = page.getByRole("button", { name: "Add brawler", exact: true });
      assert.equal(await matches.inputValue(), "0");
      assert.equal(await addBrawler.isDisabled(), true);
      await matches.fill("1");
      await addBrawler.click();
      await page.getByRole("heading", { name: "Edit entry 2", exact: true }).waitFor();
      assert.equal(await matches.inputValue(), "0");
      assert.equal(await page.getByRole("button", { name: /Export profile/ }).isEnabled(), true);
      assert.equal(await page.getByRole("button", { name: "Move up", exact: true }).isDisabled(), true);
      await page.getByRole("button", { name: "Edit queue entry 1: Shelly", exact: true }).click();
      await matches.fill("0");
      assert.equal(
        await page.getByRole("button", { name: "Export profile…" }).isDisabled(),
        true,
      );
      await page.getByRole("button", { name: /Dashboard/ }).click();
      await page
        .getByRole("button", { name: "Edit queue", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Edit entry 1", exact: true })
        .waitFor();
      await page
        .getByRole("button", {
          name: "Edit queue entry 2: Current brawler",
          exact: true,
        })
        .press("Enter");
      await page.locator(".queue-editor:focus").waitFor();
      await page.getByLabel("Brawler", { exact: true }).fill("Buzz");
      await page
        .getByRole("button", { name: "Done editing", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Edit entry 2" })
        .waitFor({ state: "detached" });
      await page.locator("#queue-entry-1:focus").waitFor();
      await page
        .getByRole("button", { name: "Edit queue entry 2: Buzz", exact: true })
        .click();
      await page
        .getByRole("button", {
          name: "Finish editing queue entry 2: Buzz",
          exact: true,
        })
        .click();
      await page
        .getByRole("heading", { name: "Edit entry 2" })
        .waitFor({ state: "detached" });
      await page.locator("#queue-entry-1:focus").waitFor();
      await page
        .getByRole("button", { name: "Edit queue entry 2: Buzz", exact: true })
        .click();
      await matches.fill("1");
      await page.getByRole("button", { name: "Move up", exact: true }).click();
      assert.match(
        await page.locator(".queue-tile strong").first().innerText(),
        /Buzz/,
      );
      await page
        .getByRole("button", { name: /Edit queue entry .*: Shelly/ })
        .click();
      await page.getByLabel("Matches", { exact: true }).fill("2");
      await selectOption(page, "Brawler selection", "Confirm in lobby");
      await page
        .getByText("2 matches", { exact: true })
        .waitFor();
      await page
        .getByRole("button", { name: "Combat settings", exact: true })
        .click();
      assert.equal(await gameMode.count(), 0);
      for (const ability of ["super", "gadget", "hypercharge"]) {
        assert.ok(await page.getByRole("checkbox", { name: ability, exact: true }).isChecked());
      }
      await page.getByRole("checkbox", { name: "hypercharge", exact: true }).uncheck();
      await page
        .getByRole("checkbox", { name: "Attack ignores walls", exact: true })
        .first()
        .check();
      const scroll = await page.getByRole("region", { name: "Queue entry editor" }).evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return {
          moved: element.scrollTop > 0,
          width: getComputedStyle(element).scrollbarWidth,
        };
      });
      assert.deepEqual(scroll, { moved: true, width: "none" });
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .click();
      await page.getByLabel("Session limit (minutes)").fill("15");
      const presets = page.getByRole("group", { name: "Performance preset" });
      await presets.getByRole("button", { name: "Power saver" }).click();
      await presets.getByRole("button", { name: "Power saver", pressed: true }).waitFor();
      await page.getByText("12 FPS", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Undo preset" }).click();
      await presets.getByRole("button", { name: "Balanced", pressed: true }).waitFor();
      assert.equal(await page.getByLabel("Session limit (minutes)").inputValue(), "15");
      const reconnectTimeout = page.getByLabel("ADB reconnect timeout (s)");
      assert.equal(await reconnectTimeout.isVisible(), false);
      await page
        .getByRole("button", { name: "Advanced performance", exact: true })
        .click();
      const lowMemory = page.getByRole("checkbox", {
        name: "Use less memory during CPU inference",
      });
      const labelGap = await lowMemory.evaluate((checkbox) => {
        const label = checkbox.closest("label");
        const text = document.createRange();
        text.selectNodeContents(label.lastChild);
        return text.getBoundingClientRect().left - checkbox.getBoundingClientRect().right;
      });
      assert.ok(labelGap >= 7, "The checkbox and label must have room between them");
      await lowMemory.press("Space");
      await reconnectTimeout.fill("45");
      const calibration = page.getByRole("region", {
        name: "Calibration",
        exact: true,
      });
      assert.equal(
        await calibration.getByLabel("ADB reconnect timeout (s)").count(),
        0,
      );
      assert.equal(
        await calibration
          .getByRole("button", { name: "Calibrate touch controls" })
          .isVisible(),
        true,
      );
      await page
        .getByRole("checkbox", { name: "Play again after a win" })
        .check();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByText("Saved", { exact: true }).waitFor();
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.equal(readWorkspaceProfile(folder).minutes, 15);
      assert.equal(readWorkspaceProfile(folder).low_memory_cpu, true);
      await page
        .getByRole("navigation", { name: "Workspace", exact: true }).getByRole("button", { name: "Brawlers", exact: true })
        .click();
      await page.getByRole("button", { name: "Export profile…" }).click();
      await pickFile(page, "Export profile", output);
      await page.getByText("profile.toml", { exact: true }).first().waitFor();
      assert.match(await readFile(output, "utf8"), /Shelly/);
      assert.match(await readFile(output, "utf8"), /lob = true/);
      assert.match(await readFile(output, "utf8"), /manual_selection = true/);
      assert.match(await readFile(output, "utf8"), /minutes = 15/);
      assert.match(await readFile(output, "utf8"), /reconnect_seconds = 45/);
      assert.match(await readFile(output, "utf8"), /low_memory_cpu = true/);
      const editedQueue = parse(await readFile(output, "utf8")).queue;
      assert.deepEqual(editedQueue.find((entry) => entry.brawler === "Shelly").abilities, [
        "super", "gadget",
      ]);
      assert.deepEqual(editedQueue.find((entry) => entry.brawler === "Buzz").abilities, [
        "super", "gadget", "hypercharge",
      ]);
      assert.match(await readFile(output, "utf8"), /^game_mode = "trio_showdown"$/m);
      assert.doesNotMatch(await readFile(output, "utf8"), /^trio_showdown =/m);
      assert.match(await readFile(output, "utf8"), /play_again_on_win = true/);
      const savedProfile = await readFile(output, "utf8");
      await page.getByRole("button", { name: "Export profile…" }).click();
      const cancelled = page.getByRole("dialog", {
        name: "Export profile",
        exact: true,
      });
      await cancelled.locator('[role="listbox"][aria-busy="false"]').waitFor();
      const manyProfiles = path.join(folder, "Many profiles");
      await mkdir(manyProfiles);
      for (let start = 0; start < 1024; start += 32)
        await Promise.all(Array.from({ length: 32 }, (_, i) =>
          writeFile(path.join(manyProfiles, `player-${start + i}.toml`), "")));
      await cancelled.getByLabel("Folder path").fill(manyProfiles);
      await cancelled.getByLabel("Folder path").press("Enter");
      const fileList = cancelled.getByRole("listbox");
      await fileList.getByRole("option", { name: "player-0.toml", exact: true }).waitFor();
      await fileList.press("End");
      const lastFile = fileList.getByRole("option", { name: "player-1023.toml", exact: true });
      assert.equal(await lastFile.getAttribute("aria-selected"), "true");
      assert.ok(await lastFile.evaluate(el => {
        const row = el.getBoundingClientRect(), list = el.closest('[role="listbox"]').getBoundingClientRect();
        return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
      }));
      assert.ok(await fileList.getByRole("option").count() < 50);
      await fileList.press("PageUp");
      const activeOption = fileList.getByRole("option", { selected: true });
      const activePosition = Number(await activeOption.getAttribute("aria-posinset"));
      assert.ok(activePosition < 1024 && activePosition > 1000);
      await fileList.press("PageDown");
      assert.equal(await lastFile.getAttribute("aria-selected"), "true");
      await cancelled.getByLabel("Search files").fill("player-1019.toml");
      await fileList.getByRole("option", { name: "player-1019.toml" }).waitFor();
      assert.equal(await fileList.getByRole("option").count(), 1);
      await cancelled.getByLabel("File name", { exact: true }).fill(output);
      await cancelled
        .getByRole("button", { name: "Save", exact: true })
        .click();
      await cancelled
        .getByText("This file already exists. Replace it?", { exact: true })
        .waitFor();
      await page.keyboard.press("Escape");
      await cancelled.waitFor({ state: "detached" });
      await page.locator('.shell[aria-busy="false"]').waitFor();
      assert.equal(await readFile(output, "utf8"), savedProfile);
      await page.getByRole("button", { name: "Open", exact: true }).click();
      await pickFile(page, "Open profile", output);
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Calibrate touch controls" })
        .click();
      await page.getByRole("button", { name: "Open screenshot" }).click();
      const imagePicker = page.getByRole("dialog", {
        name: "Open screenshot",
        exact: true,
      });
      await imagePicker.waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Open screenshot" }).and(page.locator(":focus")).press("Enter");
      await imagePicker
        .locator('[role="listbox"][aria-busy="false"]')
        .waitFor();
      await imagePicker
        .getByRole("button", { name: "New folder", exact: true })
        .click();
      await imagePicker.getByLabel("New folder name").and(page.locator(":focus")).press("Escape");
      await imagePicker.getByRole("button", { name: "New folder" }).and(page.locator(":focus")).press("Enter");
      await imagePicker.getByLabel("New folder name").fill("New captures");
      await imagePicker
        .getByRole("button", { name: "Create folder", exact: true })
        .click();
      await imagePicker
        .getByText("No matching files in this folder.", { exact: true })
        .waitFor();
      await imagePicker.getByRole("listbox", { name: "Files", exact: true }).press("Backspace");
      await imagePicker
        .getByRole("option", { name: "capture.png", exact: true })
        .click();
      await imagePicker
        .getByRole("listbox", { name: "Files", exact: true })
        .press("Enter");
      await imagePicker.waitFor({ state: "detached" });
      await page.locator('.shell[aria-busy="false"]').waitFor();
      const capture = page.locator(".cal-image");
      await capture.waitFor();
      const webp = path.join(folder, "capture.webp");
      const encoded = await capture.locator("img").evaluate(async (screenshot) => {
        await screenshot.decode();
        const canvas = document.createElement("canvas");
        canvas.width = screenshot.naturalWidth;
        canvas.height = screenshot.naturalHeight;
        canvas.getContext("2d").drawImage(screenshot, 0, 0);
        return canvas.toDataURL("image/webp");
      });
      assert.match(encoded, /^data:image\/webp;base64,/);
      await writeFile(webp, Buffer.from(encoded.split(",")[1], "base64"));
      await page.getByRole("button", { name: "Open screenshot" }).click();
      await pickFile(page, "Open screenshot", webp);
      await capture.getByAltText("capture.webp", { exact: true }).waitFor();
      await page.getByLabel("Next point X (%)").fill("");
      assert.equal(await page.getByRole("button", { name: "Place point", exact: true }).isDisabled(), true);
      await page.getByLabel("Next point X (%)").fill("1");
      await page.getByLabel("Next point Y (%)").fill("1");
      await page
        .getByRole("button", { name: "Place point", exact: true })
        .click();
      const malformed = path.join(folder, "unreadable.webp");
      await writeFile(malformed, "invalid image");
      await page.getByRole("button", { name: "Open screenshot" }).click();
      await pickFile(page, "Open screenshot", malformed);
      await page.getByRole("alert").filter({ hasText: "Could not read the screenshot." }).waitFor();
      assert.equal(await capture.getByAltText("capture.webp", { exact: true }).count(), 1);
      assert.equal(await capture.locator("span").count(), 1);
      await page.getByRole("button", { name: "Dismiss error", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "Settings", exact: true }).getAttribute("aria-current"), "location");
      await page.getByRole("button", { name: "Device settings", exact: true }).click();
      await page.getByRole("button", { name: "Calibrate touch controls" }).click();
      await capture.getByAltText("capture.webp", { exact: true }).waitFor();
      assert.equal(await capture.locator("span").count(), 1);
      if (process.env.ALYP_TEST_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-calibration.png",
          ),
        });
      const b = await capture.boundingBox();
      for (const [x, y] of [
        [0.99, 0.99],
        [0.14, 0.82],
        [0.85, 0.75],
        [0.75, 0.8],
        [0.8, 0.9],
        [0.7, 0.9],
      ])
        await capture.click({ position: { x: x * b.width, y: y * b.height } });
      await page.getByText("Adjust marked points", { exact: true }).click();
      await page
        .getByLabel("Top-left corner of the game X (%)", { exact: true })
        .fill("2");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("heading", { name: "Brawlers" }).waitFor();
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.equal(readWorkspaceProfile(folder).viewport[0], 0.02);
      await page
        .getByRole("button", { name: /^Dashboard\b/ })
        .click();
      await page.getByText("Shelly", { exact: true }).waitFor();
      assert.equal(
        await page.getByRole("button", { name: "Analyze screenshot" }).count(),
        0,
      );
      await page.getByRole("button", { name: "Debug", exact: true }).click();
      await page
        .getByText("No active session.")
        .waitFor();
      assert.equal(
        await page
          .getByRole("checkbox", { name: "Enable screenshot analysis" })
          .count(),
        0,
      );
      await page.getByRole("button", { name: "History", exact: true }).click();
      await page.getByRole("heading", { name: "History" }).waitFor();
      await page.getByText("2 matches").waitFor();
      await page.getByRole("cell", { name: "Shelly", exact: true }).waitFor();
      await page.getByRole("cell", { name: "Nita", exact: true }).waitFor();
      await page.getByRole("searchbox").fill("Nita");
      await page.getByText("1 match", { exact: true }).waitFor();
      const extended = openHistory();
      const insert = extended.prepare(
        "INSERT INTO matches(ended,brawler,outcome,seconds,mode) VALUES(?,?,?,?,?)",
      );
      for (let i = 0; i < 61; i++)
        insert.run(
          "2025-01-01T00:00:00Z",
          "Older brawler",
          "unknown",
          0,
          "legacy",
        );
      extended.close();
      await page.getByRole("searchbox").fill("");
      await page.getByRole("button", { name: "Filters", exact: true }).click();
      await page.getByLabel("To (UTC)", { exact: true }).fill("2025-01-01");
      await page.getByText("61 matches").waitFor();
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await page.getByText("Page 2 of 2").waitFor();
      assert.equal(await page.locator("tbody tr").count(), 11);
      await page.getByLabel("To (UTC)", { exact: true }).fill("");
      await page.getByLabel("From (UTC)", { exact: true }).fill("2026-01-01");
      await page.getByText("2 matches").waitFor();
      assert.equal(
        await page.getByRole("navigation", { name: "History pages" }).count(),
        0,
      );
      await page
        .getByRole("button", { name: "Choose From (UTC) date", exact: true })
        .click();
      const calendar = page.getByRole("dialog", {
        name: "From (UTC) calendar",
        exact: true,
      });
      if (process.env.ALYP_TEST_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-calendar.png",
          ),
        });
      await calendar
        .getByRole("button", { name: "2026-01-01", exact: true })
        .press("ArrowRight");
      await page.keyboard.press("Enter");
      await calendar.waitFor({ state: "detached" });
      assert.equal(
        await page.getByLabel("From (UTC)", { exact: true }).inputValue(),
        "2026-01-02",
      );
      await page
        .getByText("No matches for these filters.", { exact: true })
        .waitFor();
      await page.getByLabel("From (UTC)", { exact: true }).fill("2026-02-30");
      assert.equal(
        await page
          .getByLabel("From (UTC)", { exact: true })
          .getAttribute("aria-invalid"),
        "true",
      );
      await page.getByLabel("From (UTC)", { exact: true }).press("Escape");
      assert.equal(await page.getByLabel("From (UTC)", { exact: true }).inputValue(), "2026-01-02");
      await page.getByLabel("From (UTC)", { exact: true }).fill("2026-01-31");
      await page.getByRole("button", { name: "Choose From (UTC) date", exact: true }).click();
      await calendar.getByRole("button", { name: "Next month" }).click();
      assert.equal(await calendar.getByRole("button", { name: "2026-02-28" }).getAttribute("tabindex"), "0");
      await page.keyboard.press("Escape");
      await calendar.waitFor({ state: "detached" });
      await page.getByLabel("From (UTC)", { exact: true }).fill("2026-01-01");
      await page.getByText("2 matches").waitFor();
      const csv = path.join(folder, "matches.csv");
      await page
        .getByRole("button", { name: "Export all matches", exact: true })
        .click();
      await pickFile(page, "Export match history", csv);
      assert.match(await readFile(csv, "utf8"), /Older brawler/);
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Advanced performance", exact: true })
        .click();
      await page.getByLabel("Inference threads").fill("2");
      await page.getByLabel("Menu OCR threads").fill("3");
      const combatFps = page.getByLabel("Combat FPS");
      await combatFps.fill("12");
      await combatFps.fill("120");
      assert.equal(await combatFps.getAttribute("aria-invalid"), "true");
      assert.equal(
        (await combatFps.getAttribute("aria-describedby")) !== null,
        true,
      );
      await page
        .getByText("Enter a number from 1 to 60.", { exact: true })
        .waitFor();
      await combatFps.press("Tab");
      assert.equal(await combatFps.inputValue(), "12");
      await page
        .getByText("Previous value kept. Enter a number from 1 to 60.", {
          exact: true,
        })
        .waitFor();
      const captureEdge = page.getByLabel("Video long edge", { exact: true });
      await captureEdge.fill("200");
      await page
        .getByText("Enter 0 or a number from 320 to 8192.", { exact: true })
        .waitFor();
      await captureEdge.press("Escape");
      assert.equal(await captureEdge.inputValue(), "0");
      assert.equal(await captureEdge.getAttribute("aria-invalid"), null);
      const settingsHeading = page.getByRole("heading", { name: "Settings", exact: true });
      const settingsPosition = await settingsHeading.boundingBox();
      const settingsTabs = page.getByRole("navigation", { name: "Settings sections", exact: true });
      assert.equal(settingsPosition.x, (await settingsTabs.boundingBox()).x);
      const settingsViewport = page.locator(".settings-content");
      const settingsWindow = await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        const size = window.getContentSize();
        window.setContentSize(780, 540);
        return size;
      });
      await page.waitForFunction(() => innerWidth === 780 && innerHeight === 540);
      const compactPosition = await settingsHeading.boundingBox();
      await settingsViewport.evaluate((element) => { element.scrollTop = 0; });
      await settingsViewport.and(page.locator('[data-overflow-start="false"][data-overflow-end="true"]')).waitFor();
      await settingsViewport.evaluate((element) => { element.scrollTop = 64; });
      await settingsViewport.and(page.locator('[data-overflow-start="true"][data-overflow-end="true"]')).waitFor();
      assert.match(await settingsViewport.evaluate((element) => getComputedStyle(element).maskImage), /linear-gradient/);
      assert.equal((await settingsHeading.boundingBox()).y, compactPosition.y);
      if (process.env.ALYP_TEST_SCREENSHOT) {
        await page.screenshot({ path: process.env.ALYP_TEST_SCREENSHOT.replace(/\.png$/, "-settings-compact.png") });
      }
      const scrolled = await settingsViewport.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      });
      assert.ok(scrolled > 0);
      await settingsViewport.and(page.locator('[data-overflow-start="true"][data-overflow-end="false"]')).waitFor();
      const settingsData = settingsTabs.getByRole("button", { name: "Data", exact: true });
      await settingsData.focus();
      await page.keyboard.press("Enter");
      await settingsViewport.and(page.locator('[data-overflow-start="false"][data-overflow-end="false"]')).waitFor();
      assert.equal(await settingsData.evaluate((button) => button === document.activeElement), true);
      await settingsTabs.getByRole("button", { name: "Device & performance", exact: true }).click();
      assert.equal(await settingsViewport.evaluate((element) => element.scrollTop), 0);
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), settingsWindow);
      await page.getByRole("button", { name: "Advanced performance", exact: true }).click();
      const trophyRegion = page.getByRole("group", {
        name: "Trophy counter region",
        exact: true,
      });
      const leftBound = trophyRegion.getByLabel("Left (%)", { exact: true });
      const rightBound = trophyRegion.getByLabel("Right (%)", { exact: true });
      const oldLeft = await leftBound.inputValue();
      await leftBound.fill(await rightBound.inputValue());
      await page
        .getByText("Left must be less than right.", { exact: true })
        .waitFor();
      await leftBound.press("Escape");
      assert.equal(await leftBound.inputValue(), oldLeft);
      await page
        .getByRole("combobox", { name: "Inference device", exact: true })
        .click();
      if (process.platform === "win32") {
        assert.equal(await page.getByRole("option", { name: "Core ML", exact: true }).count(), 0);
      }
      if (process.env.ALYP_TEST_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-dropdown.png",
          ),
        });
      await page
        .getByRole("option", { name: "Automatic", exact: true })
        .focus();
      await page.keyboard.press("Home");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page
        .getByRole("combobox", { name: "Inference device", exact: true })
        .getByText("CPU", { exact: true })
        .waitFor();
      assert.equal(
        await page
          .getByRole("combobox", { name: "Inference device", exact: true })
          .innerText(),
        "CPU",
      );
      await selectOption(page, "Inference device", "Automatic");
      assert.equal(
        await page.locator('select:visible,input[type="date"]').count(),
        0,
      );
      await page
        .getByRole("checkbox", { name: "Record diagnostic trace", exact: true })
        .check();
      await page.getByLabel("Recorded frames per second").fill("3");
      await page.getByLabel("Recording limit (MB)").fill("64");
      if (process.env.ALYP_TEST_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-settings.png",
          ),
        });
      await page.waitForTimeout(700);
      const restored = await page.evaluate(() => window.alyp.request("init"));
      assert.match(restored.profile, /threads = 2/);
      assert.match(restored.profile, /ocr_threads = 3/);
      assert.match(restored.profile, /combat_fps = 12/);
      assert.match(restored.profile, /record_trace = true/);
      assert.match(restored.profile, /record_fps = 3/);
      assert.match(restored.profile, /record_limit_mb = 64/);
      await page
        .getByRole("checkbox", { name: "Record diagnostic trace", exact: true })
        .uncheck();
      await page
        .getByRole("button", { name: "Playstyles", exact: true })
        .click();
      const playstyle = (name) => page.getByRole("article").filter({
        has: page.getByRole("heading", { name, exact: true }),
      });
      for (const name of ["Support", "Survival", "Custom"]) {
        const button = playstyle(name).getByRole("button", { name: "Set as default", exact: true });
        assert.equal(await button.isEnabled(), true, name);
      }
      assert.equal(
        await playstyle("Balanced")
          .getByRole("button", { name: "Default playstyle", exact: true })
          .isDisabled(),
        true,
      );
      await playstyle("Custom").getByRole("combobox", { name: "Priority 1", exact: true }).waitFor();
      if (process.env.ALYP_TEST_SCREENSHOT) {
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].maximize(),
        );
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-playstyles.png",
          ),
        });
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].unmaximize(),
        );
      }
      await page.getByRole("button", { name: "Logs", exact: true }).click();
      await page.getByRole("heading", { name: "Logs" }).waitFor();
      await page
        .getByText("Previous capture failed", { exact: true })
        .waitFor();
      await selectOption(page, "Level", "Errors");
      await page
        .getByText("Previous capture failed", { exact: true })
        .waitFor();
      await page
        .getByText("Previous session started", { exact: true })
        .waitFor({ state: "detached" });
      assert.equal(
        await page
          .getByText("Previous session started", { exact: true })
          .count(),
        0,
      );
      await page.getByLabel("Search events", { exact: true }).fill("failed query");
      await page.getByRole("alert").filter({ hasText: /^Could not read events$/ }).waitFor();
      assert.equal(await page.getByText("Previous capture failed", { exact: true }).count(), 0);
      assert.equal(await page.getByText("No events for these filters.").count(), 0);
      await page.getByLabel("Search events", { exact: true }).fill("no match");
      await page.getByText("No events for these filters.").waitFor();
      await page
        .getByRole("button", { name: "Clear filters", exact: true })
        .click();
      await page
        .getByText("Previous session started", { exact: true })
        .waitFor();
      const consoleOutput = page.getByRole("region", {
        name: "Session output",
      });
      await page
        .getByRole("button", { name: "Hide sidebar", exact: true })
        .click();
      assert.equal(await page.locator(":focus").getAttribute("aria-label"), "Show sidebar");
      assert.ok(
        await consoleOutput.evaluate((element) => {
          const line = element.querySelector(".console-lines");
          return (
            Math.abs(element.getBoundingClientRect().left) < 1 &&
            Math.abs(line.getBoundingClientRect().left) < 1
          );
        }),
      );
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Hide sidebar", exact: true }).waitFor();
      assert.equal(await page.locator(":focus").getAttribute("aria-label"), "Hide sidebar");
      assert.deepEqual(
        await consoleOutput.locator(".console-message").allTextContents(),
        ["Previous session started", "Previous capture failed"],
      );
      const follow = page.getByRole("button", {
        name: "Follow latest",
        exact: true,
      });
      await follow.click();
      assert.equal(await follow.getAttribute("aria-pressed"), "false");
      await follow.click();
      assert.equal(
        await page.getByLabel("Search events", { exact: true }).inputValue(),
        "",
      );
      const json = path.join(folder, "events.json");
      await page
        .getByRole("button", { name: "Export logs", exact: true })
        .click();
      await pickFile(page, "Export session logs", json);
      const events = JSON.parse(await readFile(json, "utf8"));
      assert.equal(events.length, 2);
      assert.ok(
        events.some((event) => event.message === "Previous capture failed"),
      );
      const logs = openHistory();
      logs.exec(`WITH RECURSIVE seq(n) AS (
        SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<200
      ) INSERT INTO session_events(run, recorded, serial, mode, level, message)
        SELECT 'next', '2026-01-02', 'test-device', 'play', 'info', 'Frame ' || n FROM seq`);
      logs.close();
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByRole("button", { name: "Older", exact: true }).click();
      await page.getByText("Previous capture failed", { exact: true }).waitFor();
      assert.equal(await consoleOutput.locator(".console-message").count(), 2);
      const writer = openHistory();
      try {
        writer.exec("INSERT INTO session_events(run, recorded, serial, mode, level, message) VALUES ('next', '2026-01-02', 'test-device', 'play', 'info', 'Frame 201')");
      } finally {
        writer.close();
      }
      await page.getByRole("button", { name: "Newer", exact: true }).click();
      await page.getByText("Frame 200", { exact: true }).waitFor();
      const messages = consoleOutput.locator(".console-message");
      assert.equal(await messages.count(), 200);
      assert.equal(await messages.first().textContent(), "Frame 1");
      assert.equal(await messages.last().textContent(), "Frame 200");
      assert.equal(await consoleOutput.evaluate((element) => element.scrollTop), 0);
      assert.equal(await follow.getAttribute("aria-pressed"), "false");
      await follow.click();
      await page.getByText("Frame 201", { exact: true }).waitFor();
      await page.getByRole("navigation", { name: "Workspace", exact: true }).getByRole("button", { name: "Brawlers", exact: true }).click();
      await page
        .getByRole("searchbox", { name: "Search brawlers" })
        .fill("mrp");
      await page.getByRole("button", { name: "Select Mr. P", exact: true }).waitFor();
      await page
        .getByRole("searchbox", { name: "Search brawlers" })
        .fill("Hank");
      await page
        .getByRole("button", { name: "Select Hank", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Add to queue", exact: true })
        .click();
      await page.getByText("Combat settings", { exact: true }).last().click();
      assert.equal(
        await page.getByLabel("Attack hold time (s)").last().inputValue(),
        "3",
      );
      await page.getByLabel("Attack hold time (s)").last().fill("0");
      await page
        .getByRole("button", { name: "Use brawler defaults" })
        .last()
        .click();
      assert.equal(
        await page.getByLabel("Attack hold time (s)").last().inputValue(),
        "3",
      );
      await page.getByRole("button", { name: "Export profile…" }).click();
      await pickFile(page, "Export profile", output, true);
      assert.match(await readFile(output, "utf8"), /hold_seconds = 3/);
      const unchanged = await readFile(output, "utf8");
      const dimensions = await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        const size = window.getSize();
        window.setSize(780, 540);
        return size;
      });
      await page.getByRole("button", { name: "Export profile…" }).click();
      const smallPicker = page.getByRole("dialog", {
        name: "Export profile",
        exact: true,
      });
      await smallPicker
        .locator('[role="listbox"][aria-busy="false"]')
        .waitFor();
      const fileName = smallPicker.getByLabel("File name", { exact: true });
      await fileName.fill("invalid.exe");
      await smallPicker
        .getByRole("button", { name: "Save", exact: true })
        .click();
      await smallPicker
        .getByText("Choose a .toml file", { exact: true })
        .waitFor();
      await fileName.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      const dialogField = await fileName.evaluate(controlContrast);
      assert.ok(dialogField.border >= 3 && dialogField.focus >= 3);
      const bounds = await smallPicker.boundingBox();
      const viewport = await page.evaluate(() => ({
        width: innerWidth,
        height: innerHeight,
      }));
      assert.ok(
        bounds.x >= 0 &&
          bounds.y >= 0 &&
          bounds.x + bounds.width <= viewport.width &&
          bounds.y + bounds.height <= viewport.height,
      );
      if (process.env.ALYP_TEST_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-file-picker-small.png",
          ),
        });
      await smallPicker
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      await smallPicker.waitFor({ state: "detached" });
      await page.locator('.shell[aria-busy="false"]').waitFor();
      assert.equal(await readFile(output, "utf8"), unchanged);
      await app.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()[0].setSize(...size),
        dimensions,
      );
      await page
        .getByRole("button", { name: "Settings", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Appearance", exact: true })
        .click();
      const [personalization, themes] = await page
        .locator(".settings-stack > .settings-card")
        .evaluateAll((cards) =>
          cards.map((card) => card.getBoundingClientRect().toJSON()),
        );
      assert.ok(themes.top - personalization.bottom >= 12);
      const themeChoice = (name) => page
        .getByRole("radiogroup", { name: "Theme", exact: true })
        .getByRole("radio", { name, exact: true });
      await themeChoice("Light").click();
      await page.locator("html:not(.dark)").waitFor();
      await page.keyboard.press("ArrowRight");
      await page.locator("html.dark").waitFor();
      assert.equal(await themeChoice("Dark").isChecked(), true);
      assert.equal(await themeChoice("Dark").evaluate((input) => input === document.activeElement), true);
      await page.keyboard.press("ArrowLeft");
      await page.locator("html:not(.dark)").waitFor();
      assert.equal(await themeChoice("Light").isChecked(), true);
      assert.equal(
        await page.locator('[data-theme="system"] .theme-sample').count(),
        2,
      );
      const paletteLabels = Object.values(require("../themes.cjs").palettes).map(palette => palette.label);
      assert.equal(await page.locator(".theme-choice").count(), paletteLabels.length + 1);
      for (const label of paletteLabels) {
        const sample = page.locator(`[data-theme="${label.toLowerCase()}"] .theme-sample-workspace`);
        assert.deepEqual(
          await sample.evaluate(async (element) => {
            const url = getComputedStyle(element).backgroundImage.match(/url\("([^"]+)"\)/)?.[1];
            const image = new Image();
            image.src = url;
            await image.decode();
            return [new URL(url).pathname.split("/").slice(-2).join("/"), image.naturalWidth];
          }),
          [`previews/${label.toLowerCase()}.webp`, 448],
        );
      }
      const waitForWallpaper = (theme) => page.waitForFunction(async (theme) => {
        const image = document.querySelector(".dashboard-banner img");
        if (!image?.currentSrc.endsWith("/" + theme + ".webp")) return false;
        await image.decode();
        return image.naturalWidth > 0;
      }, theme);
      await themeChoice("System").click();
      await page.getByRole("button", { name: /^Dashboard/ }).click();
      await page.emulateMedia({ colorScheme: "light" });
      await waitForWallpaper("light");
      await page.locator("html:not(.dark)").waitFor();
      await page.emulateMedia({ colorScheme: "dark" });
      await waitForWallpaper("dark");
      await page.locator("html.dark").waitFor();
      assert.equal((await page.evaluate(() => window.alyp.request("init"))).theme, "system");
      await page.emulateMedia({ colorScheme: null });
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      for (const label of paletteLabels) {
        await themeChoice(label).click();
        await page
          .locator(`html[data-palette="${label.toLowerCase()}"]`)
          .waitFor();
        assert.equal(await page.evaluate(() => {
          const styles = getComputedStyle(document.documentElement);
          function luminance(token) {
            return styles.getPropertyValue(token).trim().slice(1).match(/../g)
              .map((part) => parseInt(part, 16) / 255)
              .map((value, index) => [0.2126, 0.7152, 0.0722][index] *
                (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
              .reduce((total, value) => total + value, 0);
          }
          function contrast(first, second) {
            const levels = [luminance(first), luminance(second)].sort((a, b) => b - a);
            return (levels[0] + 0.05) / (levels[1] + 0.05);
          }
          return contrast("--primary", "--primary-foreground") >= 4.5 &&
            contrast("--muted-foreground", "--popover") >= 4.5;
        }), true);
        await page.waitForFunction(
          async (theme) => (await window.alyp.request("init")).theme === theme,
          label.toLowerCase(),
        );
        const tabs = page.getByRole("navigation", { name: "Settings sections", exact: true });
        await tabs.getByRole("button", { name: "Device & performance", exact: true }).click();
        const controls = [
          page.getByLabel("Profile player tag", { exact: true }),
          page.getByRole("combobox", { name: "Inference device", exact: true }),
          page.getByRole("checkbox", { name: "Resume unfinished queue on this device", exact: true }),
        ];
        for (const control of controls) {
          assert.ok((await control.evaluate(controlContrast)).border >= 3, `${label} control border`);
          await control.focus();
          await page.keyboard.press("Tab");
          await page.keyboard.press("Shift+Tab");
          const focus = await control.evaluate((element) => element.matches(":focus-visible"));
          assert.ok(focus && (await control.evaluate(controlContrast)).focus >= 3, `${label} keyboard focus`);
        }
        await tabs.getByRole("button", { name: "Appearance", exact: true }).click();
        await page.getByRole("button", { name: /^Dashboard/ }).click();
        await waitForWallpaper(label.toLowerCase());
        await page.getByRole("button", { name: "Settings", exact: true }).click();
      }
      await themeChoice("Dark").click();
      await page.locator("html.dark").waitFor();
      await page
        .getByRole("button", { name: "Integrations", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "Discord", exact: true })
        .waitFor();
      await page
        .getByRole("heading", { name: "Telegram", exact: true })
        .waitFor();
      await page.getByText("Connecting", { exact: true }).waitFor();
      await page.getByText("Stopped", { exact: true }).nth(1).waitFor();
      await new Promise(resolve => setTimeout(resolve, 1800));
      assert.equal(await app.evaluate(() => globalThis.botStatusReads), 2);
      const goalAlerts = page.getByRole("checkbox", {
        name: "Goal alerts by direct message",
        exact: true,
      });
      assert.equal(await goalAlerts.count(), 2);
      assert.equal(await goalAlerts.first().isChecked(), false);
      await goalAlerts.first().click();
      assert.equal(await goalAlerts.first().isChecked(), true);
      assert.equal(await goalAlerts.last().isChecked(), false);
      const failureAlerts = page.getByRole("checkbox", {
        name: "Session failure alerts by direct message",
      });
      await failureAlerts.last().click();
      assert.equal(await failureAlerts.last().isChecked(), true);
      assert.equal(await failureAlerts.first().isChecked(), false);
      assert.equal(await goalAlerts.last().isChecked(), false);
      await app.evaluate(() => {
        globalThis.fetch = async (url, options) => {
          if (
            url !== "https://api.brawlstars.com/v1/players/%23PPY" ||
            options.headers.Authorization !== "Bearer fixture-token"
          )
            throw Error("Invalid request");
          return Response.json({
            tag: "#PPY",
            name: "Test player",
            brawlers: [
              { name: "NITA", trophies: 499 },
              { name: "SHELLY", trophies: 500 },
              { name: "HANK", trophies: 450 },
              { name: "NEW BRAWLER", trophies: 2000 },
            ],
          });
        };
      });
      await page
        .getByRole("button", { name: "Push all to", exact: true })
        .click();
      await page.getByLabel("Player tag").fill("#ppy");
      await page.getByLabel("Brawl Stars API key").fill("fixture-token");
      const target = page.getByLabel("Trophy target per brawler");
      assert.equal(await target.inputValue(), "");
      await target.fill("0");
      assert.equal(await target.evaluate(input => input.validity.rangeUnderflow), true);
      await target.fill("500");
      await page
        .getByRole("button", { name: "Preview queue", exact: true })
        .click();
      await page
        .getByText("2 of 4 owned brawlers below 500 trophies.")
        .waitFor();
      await app.evaluate(() => {
        const online = globalThis.fetch;
        globalThis.fetch = async () => {
          globalThis.fetch = online;
          throw Error("Offline");
        };
      });
      await page.getByRole("button", { name: "Refresh roster" }).click();
      await page.getByRole("alert").filter({ hasText: "Could not reach the Brawl Stars API" }).waitFor();
      await page.getByText(/Last saved roster/).waitFor();
      await page.getByLabel("Trophy target per brawler").fill("501");
      await page
        .getByText("3 of 4 owned brawlers below 501 trophies.")
        .waitFor();
      await page.getByLabel("Trophy target per brawler").fill("500");
      const sortBounds = await page.getByRole("combobox", { name: "Trophy run order" }).boundingBox();
      const rosterBounds = await page.getByRole("list", { name: "Brawlers in run order" }).boundingBox();
      assert.ok(sortBounds && rosterBounds && rosterBounds.y >= sortBounds.y + sortBounds.height + 12);
      assert.deepEqual(
        await page
          .locator(".push-roster .push-brawler")
          .allTextContents(),
        ["NITA", "HANK"],
      );
      await page
        .getByRole("button", { name: "Replace current queue", exact: true })
        .click();
      await selectOption(page, "Trophy run order", "Lowest trophies first");
      assert.deepEqual(
        await page
          .locator(".push-roster .push-brawler")
          .allTextContents(),
        ["HANK", "NITA"],
      );
      await selectOption(page, "Trophy run order", "Highest trophies first");
      await page
        .getByRole("button", { name: /^Dashboard\b/ })
        .click();
      assert.equal(await page.locator(".queue-strip li").count(), 2);
      assert.deepEqual(
        await page.locator(".queue-strip li small").allTextContents(),
        ["Reach 500 trophies", "Reach 500 trophies"],
      );
      await page
        .getByRole("button", { name: /Edit queue entry 1: NITA/ })
        .click();
      await page.getByRole("heading", { name: "Edit entry 1" }).waitFor();
      await page.getByRole("checkbox", { name: "Owned only" }).check();
      assert.equal(await page.locator(".brawler-catalog button").count(), 4);
      await page.getByRole("button", { name: "Select NEW BRAWLER" }).click();
      await page.getByRole("heading", { name: "NEW BRAWLER" }).waitFor();
      await page.getByRole("button", { name: /^Select Nita$/i }).click();
      assert.equal(
        await page.getByLabel("Target matches", { exact: true }).inputValue(),
        "0",
      );
      assert.equal(
        await page.getByLabel("Target trophies", { exact: true }).inputValue(),
        "500",
      );
      await page
        .getByRole("button", { name: "Edit queue entry 1: NITA" })
        .click();
      const tiles = page.locator(".queue-tile");
      assert.equal(await page.locator(".brawler-selection").count(), 0);
      await page
        .getByRole("button", { name: "Combat settings", exact: true })
        .click();
      const attackRange = page.getByLabel("Attack range", { exact: true });
      const nita = require("../../assets/brawlers.json").find(
        (row) => row.name === "Nita",
      );
      assert.equal(Number(await attackRange.inputValue()), nita.combat.reach);
      await attackRange.fill("0");
      assert.equal(await attackRange.getAttribute("aria-invalid"), "true");
      await attackRange.press("Tab");
      assert.equal(Number(await attackRange.inputValue()), nita.combat.reach);
      await page
        .getByRole("button", { name: "Combat settings", exact: true })
        .click();
      assert.equal(
        await page.getByRole("button", { name: "Scroll queue right" }).count(),
        0,
      );
      const queueWidth = await page
        .locator(".queue-strip")
        .evaluate(
          (list) =>
            list.getBoundingClientRect().right -
            list.lastElementChild.getBoundingClientRect().right,
        );
      assert.ok(Math.abs(queueWidth) < 1);
      assert.equal(await page.locator(".queue-remove").count(), 2);
      assert.equal(
        await page
          .locator(".queue-remove")
          .first()
          .evaluate(
            (button) =>
              button.getBoundingClientRect().left ===
                button.previousElementSibling.getBoundingClientRect().right &&
              getComputedStyle(button).borderRadius === "0px",
          ),
        true,
      );
      await tiles.first().dragTo(tiles.last());
      assert.deepEqual(await tiles.locator("strong").allTextContents(), [
        "HANK",
        "NITA",
      ]);
      await page
        .getByRole("button", { name: "Sort queue", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Highest trophies first", exact: true })
        .click();
      assert.deepEqual(await tiles.locator("strong").allTextContents(), [
        "NITA",
        "HANK",
      ]);
      assert.equal(
        await page.getByLabel("Brawler", { exact: true }).inputValue(),
        "NITA",
      );
      const dock = await page.locator(".queue-dock").boundingBox();
      assert.ok(
        Math.abs(
          dock.y + dock.height - (await page.evaluate(() => innerHeight)),
        ) < 2,
      );
      assert.equal(await page.locator("summary,details").count(), 0);
      await page
        .getByRole("button", { name: "Clear queue", exact: true })
        .click();
      const confirmation = page.getByRole("dialog", { name: "Clear queue?" });
      await confirmation.getByRole("button", { name: "Cancel" }).click();
      assert.equal(await tiles.count(), 2);
      await page
        .getByRole("button", { name: "Clear queue", exact: true })
        .click();
      await confirmation.getByRole("button", { name: "Clear queue" }).click();
      assert.equal(await tiles.count(), 0);
      await page.getByRole("button", { name: /^Dashboard\b/ }).click();
      await page.getByRole("button", { name: "Choose a brawler", exact: true }).click();
      await page.getByRole("region", { name: "Brawler catalog" }).waitFor();
      const pylaQueue = path.join(folder, "latest_brawler_data.json");
      await writeFile(
        pylaQueue,
        JSON.stringify([
          { brawler: "Nita", type: "trophies", trophies: 499, push_until: "500" },
          { brawler: "Poco", type: "trophies", trophies: 0, push_until: 550 },
          {
            brawler: "Hank",
            type: " WINS ",
            wins: "4",
            push_until: "7",
            automatically_pick: "false",
          },
          { brawler: "Buzz", type: "wins", wins: 7, push_until: 7 },
        ]),
      );
      await page
        .getByRole("button", { name: "Load queue", exact: true })
        .click();
      await pickFile(page, "Load queue", pylaQueue);
      assert.deepEqual(await tiles.locator("strong").allTextContents(), [
        "Nita",
        "Poco",
        "Hank",
      ]);
      assert.deepEqual(await tiles.locator("small").allTextContents(), [
        "Reach 500 trophies",
        "Reach 550 trophies",
        "3 wins",
      ]);
      await page
        .getByRole("button", { name: "Sort queue", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Lowest trophies first", exact: true })
        .click();
      assert.deepEqual(await tiles.locator("strong").allTextContents(), [
        "Hank",
        "Poco",
        "Nita",
      ]);
      assert.deepEqual(await tiles.locator("small").allTextContents(), [
        "3 wins",
        "Reach 550 trophies",
        "Reach 500 trophies",
      ]);
      const previousSize = await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        const previousSize = window.getSize();
        window.setSize(780, 540);
        return previousSize;
      });
      const strip = page.locator(".queue-strip");
      assert.equal(
        await strip.evaluate(
          (element) => getComputedStyle(element).scrollbarWidth,
        ),
        "none",
      );
      await page.getByRole("button", { name: "Scroll queue right" }).click();
      await page.waitForFunction(
        () =>
          document.querySelector(".queue-strip").dataset.overflowStart ===
          "true",
      );
      await app.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()[0].setSize(...size),
        previousSize,
      );
      if (process.env.ALYP_TEST_SCREENSHOT) {
        await page.locator(".brawlers-page").evaluate((panel) => {
          panel.scrollTop = 0;
        });
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-queue.png",
          ),
        });
      }
      await app.evaluate(
        ({ ipcMain }, previewImages) => {
          const selection = { id: "fixture-selection", brawler: "Hank" };
          let confirmed = false;
          globalThis.clearFixturePreview = false;
          globalThis.fixtureReconnecting = false;
          globalThis.fixturePreviewRequests = 0;
          globalThis.fixtureStateRequests = 0;
          globalThis.reconnectPollTimes = [];
          globalThis.fixtureStatusError = false;
          globalThis.fixtureSelectionAcknowledged = false;
          let paused = false;
          let stopped = false;
          const dispatch = ipcMain._invokeHandlers.get("alyp");
          ipcMain.removeHandler("alyp");
          ipcMain.handle("alyp", (event, command, args) => {
            if (command === "state") globalThis.fixtureStateRequests++;
            if (command === "devices") return { "selection-fixture": "device" };
            if (command === "confirmSelection") {
              if (args.id !== selection.id) throw new Error("Wrong selection");
              confirmed = true;
            }
            if (command === "pause") paused = args.enabled;
            if (command === "stop") stopped = true;
            if (stopped && (command === "stop" || command === "state"))
              return { active: false, state: "Session ended" };
            if (command === "state" && args.serial !== "selection-fixture")
              return { active: false, state: "Ready" };
            if (command === "state" && globalThis.fixtureStatusError)
              throw Error(
                "The running Alyp session on selection-fixture did not respond.",
              );
            if (command === "state" && args.preview) {
              if (!globalThis.fixturePreviewRequests) globalThis.previewStarted = performance.now();
              globalThis.fixturePreviewRequests++;
              if (globalThis.fixtureReconnecting)
                globalThis.reconnectPollTimes.push(performance.now());
            }
            const frame = globalThis.frozenPreviewFrame ?? globalThis.fixturePreviewRequests;
            const revision = "b".repeat(32);
            const cursor = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:" + frame;
            if (["state", "confirmSelection", "pause"].includes(command))
              return {
                active: true,
                queue_revision: revision,
                queue_index: 0,
                matches: 2,
                wins: 0,
                ...(args.queue_revision !== revision && {
                  queue: [{ brawler: "Hank", wins: 1 }],
                }),
                paused,
                game_mode: "duo_showdown",
                recording: globalThis.fixtureRecording,
                phase: globalThis.fixtureStopping
                  ? "stopping"
                  : globalThis.fixtureReturning
                  ? "returning-lobby"
                  : paused
                  ? "paused"
                  : globalThis.fixtureReconnecting
                  ? "reconnecting"
                  : globalThis.fixtureSelectionAcknowledged
                  ? "selection"
                  : confirmed
                    ? "menu"
                    : "selection",
                state: globalThis.fixtureReturning
                  ? "Returning to lobby"
                  : globalThis.fixtureReconnecting
                  ? "Waiting for the selected Android device"
                  : globalThis.fixtureSelectionAcknowledged
                  ? "Select Hank in Brawl Stars"
                  : confirmed
                    ? args.queue_revision === revision ? "Start match" : "Starting"
                    : "Select Hank in Brawl Stars",
                frame_live: confirmed && !paused && !globalThis.fixtureReconnecting && !globalThis.fixtureStaleCapture,
                frame_stale: !!globalThis.fixtureStaleCapture,
                timings: confirmed
                  ? {
                      capture: "video",
                      capture_size: [1280, 720],
                      vision_ms: 12,
                      decision_ms: 2,
                      ocr_ms: 164,
                      decoded: frame * 2,
                      used: frame,
                      sample_time: frame / 20,
                      capture_started: 1,
                    }
                  : null,
                selection: confirmed ? null : selection,
                preview_cursor:
                  confirmed && !globalThis.clearFixturePreview ? cursor : null,
                ...(confirmed &&
                  !globalThis.clearFixturePreview &&
                  args.preview &&
                  args.cursor !== cursor && {
                    image: previewImages[frame % previewImages.length],
                  }),
              };
            return dispatch(event, command, args);
          });
        },
        await app.evaluate(({ nativeImage }, source) => {
          const picture = nativeImage.createFromPath(source);
          return [70, 85].map((quality) =>
            picture.toJPEG(quality).toString("base64"),
          );
        }, image),
      );
      await page
        .getByRole("button", { name: /^Dashboard\b/ })
        .click();
      await page
        .getByRole("combobox", { name: "Select Android device", exact: true })
        .click();
      const selected = page.getByRole("combobox", {
        name: "Select Android device",
        exact: true,
      });
      const fixture = page.getByRole("option", { name: /^selection-fixture/ });
      await Promise.race([
        fixture.waitFor(),
        selected.filter({ hasText: "selection-fixture" }).waitFor(),
      ]);
      if (!(await selected.textContent()).includes("selection-fixture"))
        await fixture.click();
      const confirmPick = page.getByRole("button", {
        name: "Confirm Hank",
        exact: true,
      });
      const selectionGuide = page.getByText(
        "Select Hank in Brawl Stars and return to the lobby.", { exact: true },
      );
      await selectionGuide.waitFor();
      await page.getByRole("button", { name: "Logs", exact: true }).click();
      const sessionBar = page.getByRole("region", { name: "Active session" });
      await sessionBar.getByRole("status").and(selectionGuide).waitFor();
      assert.equal(await confirmPick.getAttribute("aria-describedby"), "session-state-detail");
      const compactSession = await page.context().newCDPSession(page);
      try {
        await compactSession.send("Emulation.setDeviceMetricsOverride", {
          width: 780, height: 540, deviceScaleFactor: 1, mobile: false,
        });
        assert.ok(await sessionBar.evaluate((element) => element.scrollWidth === element.clientWidth));
        if (process.env.ALYP_TEST_SCREENSHOT)
          await page.screenshot({ path: process.env.ALYP_TEST_SCREENSHOT.replace(/\.png$/, "-session.png") });
      } finally {
        await compactSession.send("Emulation.clearDeviceMetricsOverride");
        await compactSession.detach();
      }
      await app.evaluate(() => { globalThis.fixtureSelectionAcknowledged = true; });
      await confirmPick.click();
      await sessionBar.getByText("Selection confirmed", { exact: true }).waitFor();
      assert.equal(await confirmPick.count(), 0);
      await app.evaluate(() => { globalThis.fixtureSelectionAcknowledged = false; });
      await sessionBar.getByRole("button", { name: "Pause", exact: true }).click();
      await sessionBar.getByText("Paused", { exact: true }).waitFor();
      await sessionBar.getByRole("button", { name: "Resume", exact: true }).click();
      await sessionBar.getByText("In menus", { exact: true }).waitFor();
      await sessionBar.getByRole("button", { name: "Open session dashboard", exact: true }).click();
      assert.equal(await sessionBar.count(), 0);
      await page.getByText("Start match", { exact: true }).first().waitFor();
      await page.getByText("Duo Showdown", { exact: true }).waitFor();
      await page.locator("dt").filter({ hasText: "Current entry" })
        .locator("+ dd").filter({ hasText: "Hank" }).waitFor();
      const progress = page.getByRole("progressbar", { name: "Wins" });
      assert.equal(await progress.getAttribute("max"), "1");
      assert.equal(await progress.getAttribute("value"), "0");
      assert.equal(await confirmPick.count(), 0);
      assert.equal(await page.locator(".dashboard figure").count(), 0);
      await app.evaluate(() => { globalThis.fixtureReturning = true; });
      await page.getByText("Returning to lobby", { exact: true }).waitFor();
      assert.equal(await page.locator("dt").filter({ hasText: "Current entry" }).count(), 0);
      assert.ok(await page.getByRole("button", { name: "Stop", exact: true }).isEnabled());
      await app.evaluate(() => { globalThis.fixtureReturning = false; });
      await app.evaluate(() => { globalThis.fixtureStopping = true; });
      await page.getByText("Stopping", { exact: true }).waitFor();
      assert.ok(await page.getByRole("button", { name: "Pause", exact: true }).isDisabled());
      assert.ok(await page.getByRole("button", { name: "Stop", exact: true }).isDisabled());
      await app.evaluate(() => { globalThis.fixtureStopping = false; });
      assert.equal(
        await app.evaluate(() => globalThis.fixturePreviewRequests),
        0,
      );
      await page.getByRole("button", { name: "Debug", exact: true }).click();
      await page.getByText("Latest game frame", { exact: true }).waitFor();
      await page.getByText(/^(?:1[4-9]|2\d) FPS preview$/).waitFor();
      await page.getByText("40 FPS capture", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Freeze preview" }).click();
      await page.getByText("Frozen frame", { exact: true }).waitFor();
      assert.ok(await sessionBar.getByRole("button", { name: "Pause", exact: true }).isEnabled());
      assert.equal(await page.locator(".debug-rates").count(), 0);
      await page.getByRole("button", { name: "Resume preview" }).click();
      await page.getByText("Latest game frame", { exact: true }).waitFor();
      const menuRead = page.locator("#debug-timings div")
        .filter({ has: page.getByText("Last menu read", { exact: true }) })
        .getByText("164 ms", { exact: true });
      assert.equal(await menuRead.count(), 0);
      await page.getByRole("button", { name: "Frame details" }).click();
      await menuRead.waitFor();
      await page.getByText("1280 × 720", { exact: true }).waitFor();
      await page.getByText("20 FPS decisions", { exact: true }).waitFor();
      assert.ok(await page.locator(".debug-metrics").evaluate((footer) =>
        footer.getBoundingClientRect().bottom <= footer.closest(".debug-page").getBoundingClientRect().bottom,
      ));
      await sessionBar.getByRole("button", { name: "Pause", exact: true }).click();
      await page.getByText("Last captured frame", { exact: true }).waitFor();
      assert.equal(await page.locator(".debug-metrics").count(), 0);
      assert.ok(await page.getByRole("button", { name: "Export JPEG", exact: true }).isEnabled());
      await sessionBar.getByRole("button", { name: "Resume", exact: true }).click();
      await page.getByText("Latest game frame", { exact: true }).waitFor();
      await page.getByText(/^(?:[5-9]|[12]\d) FPS preview$/).waitFor();
      const frozenAt = await app.evaluate(() =>
        globalThis.frozenPreviewFrame = globalThis.fixturePreviewRequests
      );
      await page.getByText("0 FPS preview", { exact: true }).waitFor();
      const requestCount = await app.evaluate(() => globalThis.fixturePreviewRequests);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const afterFreeze = await app.evaluate(() => {
        delete globalThis.frozenPreviewFrame;
        return globalThis.fixturePreviewRequests;
      });
      assert.ok(requestCount > frozenAt);
      assert.ok(afterFreeze > requestCount && afterFreeze - requestCount <= 6);
      await app.evaluate(() => { globalThis.fixtureStaleCapture = true; });
      await page.getByText("Waiting for a fresh Android frame", { exact: true }).waitFor();
      await page.getByText("Last captured frame", { exact: true }).waitFor();
      assert.equal(await page.locator(".debug-metrics").count(), 0);
      await app.evaluate(() => { globalThis.fixtureStaleCapture = false; });
      await page.getByText(/^(?:[5-9]|[12]\d) FPS preview$/).waitFor();
      const window = await app.browserWindow(page);
      await window.evaluate((win) => {
        if (process.platform === "win32") win.minimize();
        else win.emit("minimize");
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(await page.locator(".debug-capture").count(), 0);
      const whileMinimized = await app.evaluate(
        () => globalThis.fixtureStateRequests,
      );
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.equal(
        await app.evaluate(() => globalThis.fixtureStateRequests),
        whileMinimized,
      );
      await window.evaluate((win) => {
        if (process.platform === "win32") win.restore();
        else win.emit("restore");
      });
      await page.getByText(/^(?:[5-9]|[12]\d) FPS preview$/).waitFor();
      const jpeg = path.join(folder, "debug-frame.jpg");
      await page
        .getByRole("button", { name: "Export JPEG", exact: true })
        .click();
      await pickFile(page, "Export JPEG", jpeg);
      assert.equal(
        (await readFile(jpeg)).subarray(0, 2).toString("hex"),
        "ffd8",
      );
      await page.getByRole("button", { name: "Frame details", expanded: true }).waitFor();
      await page.getByText(/12 ms/).waitFor();
      await app.evaluate(() => {
        globalThis.fixtureStatusError = true;
      });
      await page.getByText("Last captured frame", { exact: true }).waitFor();
      assert.equal(await page.locator(".debug-metrics").count(), 0);
      assert.ok(await page.getByRole("button", { name: "Export JPEG", exact: true }).isEnabled());
      await page.getByRole("button", { name: "Dismiss error" }).click();
      assert.ok(await page.getByText("Last captured frame", { exact: true }).isVisible());
      await app.evaluate(() => {
        globalThis.fixtureStatusError = false;
      });
      await page.getByText("Latest game frame", { exact: true }).waitFor();
      await page.getByText(/^(?:[5-9]|[12]\d) FPS preview$/).waitFor();
      await page.getByRole("button", { name: "Logs", exact: true }).click();
      await app.evaluate(() => {
        globalThis.fixtureReconnecting = true;
      });
      await sessionBar.getByText("Waiting for the selected Android device", { exact: true }).waitFor();
      await app.evaluate(() => { globalThis.reconnectPollTimes = []; });
      await page.getByRole("button", { name: "Debug", exact: true }).click();
      await page.getByText("Last captured frame", { exact: true }).waitFor();
      await page.getByRole("status")
        .filter({ hasText: "Waiting for the selected Android device" }).waitFor();
      assert.equal(await page.getByText(/12 ms/).count(), 0);
      assert.equal(await menuRead.count(), 0);
      await app.evaluate(async () => {
        const deadline = performance.now() + 5000;
        while (globalThis.reconnectPollTimes.length < 2 && performance.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
      });
      const [firstPoll, secondPoll] = await app.evaluate(() => globalThis.reconnectPollTimes);
      assert.ok(secondPoll - firstPoll >= 900, "Reconnecting should poll at idle speed");
      await app.evaluate(() => {
        globalThis.clearFixturePreview = true;
      });
      await page.locator("figure img").waitFor({ state: "detached" });
      const statusAlert = page
        .getByRole("alert")
        .filter({ hasText: "did not respond" });
      await app.evaluate(() => {
        globalThis.fixtureStatusError = true;
      });
      await statusAlert.waitFor();
      await app.evaluate(() => {
        globalThis.fixtureStatusError = false;
      });
      await statusAlert.waitFor({ state: "detached" });
      await app.evaluate(() => {
        globalThis.fixtureRecording = {
          saved: true, error: "Older trace is in use.", bytes: 4096,
          limit_reached: true, limit_kind: "size", frames_written: 0,
        };
      });
      await page.getByRole("button", { name: "Logs", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "Diagnostic recording saved" }).waitFor();
      await page.getByRole("alert").filter({ hasText: "Older trace is in use." }).waitFor();
      await page.getByText("No frames were saved for replay.", { exact: true }).waitFor();
      const keptLine = await page.getByText("Frame 190", { exact: true }).elementHandle();
      const eventWriter = openHistory();
      try {
        eventWriter.exec("INSERT INTO session_events(run, recorded, serial, mode, level, message) VALUES ('later', '2026-01-02T12:00:00Z', 'test-device', 'play', 'info', 'Next run started')");
      } finally {
        eventWriter.close();
      }
      await page.getByText("Next run started", { exact: true }).waitFor();
      assert.ok(await keptLine.evaluate(el => el.isConnected && el.textContent === "Frame 190"));
      const sessionTimes = await page.locator(".console-session header time").allTextContents();
      assert.equal(new Set(sessionTimes).size, 2);
      await keptLine.dispose();
      await sessionBar.getByRole("button", { name: "Stop", exact: true }).click();
      await sessionBar.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);
    } catch (error) {
      const sample = await app.evaluate(() => {
        if (!globalThis.fixturePreviewRequests) return null;
        return { requests: globalThis.fixturePreviewRequests, elapsed: performance.now() - globalThis.previewStarted };
      });
      if (sample) t.diagnostic(`${sample.requests} preview requests in ${Math.round(sample.elapsed)} ms`);
      console.error(
        await (await app.firstWindow()).locator("body").innerText(),
      );
      throw error;
    } finally {
      await app.close();
    }
  },
);
