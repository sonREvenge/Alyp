const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, rm, writeFile } = require("node:fs/promises");
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const os = require("node:os");
const { _electron } = require("playwright-core");

async function select(page, name, option) {
  await page.getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
  await page.locator('.history-page[aria-busy="false"]').waitFor();
}

test(
  "brawler history filters, sorts and paginates complete summaries in the themed UI",
  { timeout: 60000 },
  async () => {
    const root = path.resolve(__dirname, "..");
    const folder = await mkdtemp(path.join(os.tmpdir(), "alyp-history-"));
    await writeFile(
      path.join(folder, "workspace.json"),
      JSON.stringify({ displayName: "Alex" }),
    );
    await mkdir(path.join(folder, "Alyp"));
    const db = new DatabaseSync(path.join(folder, "Alyp", "matches.sqlite3"));
    db.exec(
      "PRAGMA busy_timeout=2000; CREATE TABLE matches(id INTEGER PRIMARY KEY, ended TEXT, brawler TEXT, outcome TEXT, seconds REAL, mode TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO matches(ended,brawler,outcome,seconds,mode) VALUES(?,?,?,?,?)",
    );
    insert.run("2026-01-03T12:00:00Z", "Shelly", "win", 60, "play");
    insert.run("2026-01-03T12:30:00Z", "Shelly", "unknown", 30, "play");
    insert.run("2026-01-04T12:00:00Z", "Nita", "loss", 60, "observe");
    insert.run(null, "", "draw", 30, "legacy");
    for (let i = 1; i <= 25; i++)
      insert.run(
        "2026-01-02T12:00:00Z",
        "Custom " + String(i).padStart(2, "0"),
        "unknown",
        i === 1 ? 0.25 : 0,
        "legacy",
      );
    const env = {
      ...process.env,
      LOCALAPPDATA: folder,
      APPDATA: folder,
      XDG_DATA_HOME: folder,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    let app;
    try {
      app = await _electron.launch({
        executablePath: process.env.ALYP_TEST_EXE || require("electron"),
        args: [
          ...(process.env.ALYP_TEST_EXE ? ["desktop"] : [root, "desktop"]),
          "--user-data-dir=" + folder,
        ],
        env,
      });
      const page = await app.firstWindow();
      const browser = await page.context().newCDPSession(page);
      await browser.send("Emulation.setTimezoneOverride", { timezoneId: "Europe/Paris" });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.getByRole("button", { name: "History", exact: true }).click();
      await page.getByText("29 matches").waitFor();
      assert.deepEqual(await page.getByRole("columnheader").allTextContents(), [
        "Brawler", "Ended (UTC)", "Result", "Duration",
      ]);
      assert.equal(await page.getByRole("combobox", { name: "Filter by mode" }).count(), 0);
      assert.equal(await page.getByRole("combobox", { name: "Filter by game mode" }).count(), 0);
      await page.getByRole("cell", { name: "Nita", exact: true }).waitFor();
      db.exec(`
        INSERT INTO run_accounts VALUES ('a','AAA'),('b','BBB');
        UPDATE matches SET run='a' WHERE id IN (1,2);
        UPDATE matches SET run='b' WHERE id=3;
        UPDATE matches SET game_mode='brawl_ball' WHERE id=1;
        UPDATE matches SET game_mode='duo_showdown' WHERE id=3;
        INSERT INTO matches(id,ended,run,brawler,outcome) VALUES
          (10001,'2026-01-01','legacy','Nita','win'),
          (10002,'2026-01-02','b','Shelly','win'),
          (10003,'2026-01-02','a','R T','win'),
          (10004,'2026-01-03T23:59:59Z','a','R-T','win'),
          (10005,'2026-01-03T23:59:59Z','a','R-T','loss'),
          (10006,'2026-01-03','a','Bull','win'),
          (10007,'2026-01-04','a','Shelly','win');
        INSERT INTO match_trophies VALUES
          (10001,240,250),(10002,690,700),(10003,170,180),(10004,180,185),
          (10005,198,190),(10006,95,100),(10007,199,200);
      `);
      await page.getByRole("button", { name: "Trophy history" }).click();
      const chart = page.getByRole("dialog", { name: "Trophy history" });
      await chart.getByRole("heading", { name: "100 latest trophies", exact: true }).waitFor();
      db.exec(`
        INSERT INTO matches(id,ended,run,brawler,outcome) VALUES(10008,'2026-01-05','b','Shelly','win');
        INSERT INTO match_trophies VALUES(10008,700,710);
      `);
      await select(page, "Brawler trophy history", "Shelly");
      await chart.getByRole("heading", { name: "200 latest trophies", exact: true }).waitFor();
      await select(page, "Brawler trophy history", "R-T");
      await chart.getByRole("heading", { name: "190 latest trophies", exact: true }).waitFor();
      await chart.getByRole("cell", { name: "180", exact: true }).waitFor();
      assert.equal(await chart.getByRole("cell", { name: "1/3/2026, 11:59:59 PM UTC", exact: true }).count(), 2);
      for (const [index, trophies] of [[1, 185], [2, 190]]) {
        const point = await chart.locator(".trophy-chart svg > circle").nth(index).boundingBox();
        await page.mouse.move(point.x + point.width / 2, point.y + point.height / 2);
        await chart.locator("output").getByText(trophies + " trophies").waitFor();
        assert.match(await chart.locator("output time").textContent(), /Jan 3.*11:59 PM UTC/);
      }
      const dots = chart.locator(".chart-point");
      const plot = chart.locator(".trophy-chart-scroll");
      const tooltip = chart.locator(".chart-tooltip");
      const bounds = await plot.boundingBox();
      const point = await dots.nth(1).boundingBox();
      const x = point.x + point.width / 2;
      const y = bounds.y + 16;
      await page.mouse.move(x, y);
      const firstTip = await tooltip.boundingBox();
      assert.ok(firstTip.x > x && firstTip.y > y);
      await page.mouse.move(x + 4, y + 20);
      const movedTip = await tooltip.boundingBox();
      assert.ok(Math.abs(movedTip.x - firstTip.x - 4) <= 1);
      assert.ok(Math.abs(movedTip.y - firstTip.y - 20) <= 1);
      const rightEdge = bounds.x + bounds.width - 3;
      const lowerEdge = bounds.y + bounds.height - 4;
      await page.mouse.move(rightEdge, lowerEdge);
      const edgeTip = await tooltip.boundingBox();
      assert.ok(edgeTip.x >= bounds.x && edgeTip.x + edgeTip.width < rightEdge);
      assert.ok(edgeTip.y >= bounds.y && edgeTip.y + edgeTip.height < lowerEdge);
      await page.mouse.move(x, bounds.y + bounds.height + 4);
      await tooltip.waitFor({ state: "detached" });
      const xs = await dots.evaluateAll((nodes) => nodes.map((point) => point.cx.baseVal.value));
      assert.equal(xs[1] - xs[0], xs[2] - xs[1]);
      assert.equal(await dots.nth(2).getAttribute("data-result"), "loss");
      assert.equal(await chart.getByRole("group", { name: "Chart range" }).count(), 0);
      await select(page, "Brawler trophy history", "All brawlers");
      await chart.getByRole("heading", { name: "490 tracked trophies", exact: true }).waitFor();
      await chart.getByRole("columnheader", { name: "Brawlers tracked" }).waitFor();
      await select(page, "Player account", "#BBB");
      await chart.getByRole("heading", { name: "710 tracked trophies", exact: true }).waitFor();
      await select(page, "Player account", "Unassigned");
      await chart.getByRole("heading", { name: "250 tracked trophies", exact: true }).waitFor();
      await select(page, "Brawler trophy history", "Nita");
      await chart.getByRole("heading", { name: "250 latest trophies", exact: true }).waitFor();
      assert.equal(await chart.getByRole("cell", { name: "190", exact: true }).count(), 0);
      await page.keyboard.press("Escape");
      await chart.waitFor({ state: "detached" });
      db.exec(`
        INSERT INTO run_accounts VALUES ('c','CCC');
        INSERT INTO matches(id,ended,run,brawler,outcome) VALUES(10009,'2026-01-03','c','Nita','win');
      `);
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByRole("columnheader", { name: "Trophies", exact: true }).waitFor();
      await page.getByText("-8", { exact: true }).and(page.locator('[aria-label="198 to 190 trophies"]')).waitFor();
      const filterButton = page.getByRole("button", { name: /^Filters/ });
      assert.equal(await filterButton.getAttribute("aria-expanded"), "false");
      await filterButton.click();
      await select(page, "Filter by account", "#CCC");
      await filterButton.click();
      assert.equal((await filterButton.textContent()).trim(), "Filters (1)");
      await filterButton.click();
      await page.getByRole("button", { name: "Trophy history" }).click();
      await chart.getByText("No trophy results recorded.", { exact: true }).waitFor();
      assert.equal(await chart.getByRole("combobox", { name: "Player account" }).innerText(), "#CCC");
      await select(page, "Player account", "#BBB");
      await chart.getByRole("heading", { name: "710 latest trophies", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await chart.waitFor({ state: "detached" });
      await select(page, "Filter by account", "All accounts");
      db.exec(`
        WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<8191)
        INSERT INTO matches(id,ended,run,brawler,outcome)
        SELECT 20000+i,'2026-02-01','a','Spike','win' FROM n;
        INSERT INTO match_trophies
        SELECT id,500,CASE id WHEN 21000 THEN 1000 WHEN 24000 THEN 0 ELSE 500 END
        FROM matches WHERE id>=20000;
      `);
      await page.getByRole("button", { name: "Trophy history" }).click();
      await select(page, "Brawler trophy history", "Spike");
      await chart.getByRole("heading", { name: "500 latest trophies", exact: true }).waitFor();
      assert.equal(await chart.locator(".chart-point").count(), 0);
      await chart.getByRole("button", { name: "All", exact: true }).click();
      const curve = (await chart.locator(".chart-series").getAttribute("d")).split(" C");
      assert.ok(curve.length < 1800);
      assert.ok(curve.some(point => point.endsWith(",26.0")));
      assert.ok(curve.some(point => point.endsWith(",184.0")));
      const graph = chart.getByRole("group", { name: /^Trophy chart/ });
      await graph.press("Home");
      await graph.press("ArrowRight");
      await chart.locator("output").getByText("500 trophies", { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await chart.waitFor({ state: "detached" });
      db.exec("DELETE FROM match_trophies WHERE match_id >= 10001; DELETE FROM matches WHERE id >= 10001;");

      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByRole("columnheader", { name: "Game mode", exact: true }).waitFor();
      await page.getByRole("cell", { name: "Duo Showdown", exact: true }).waitFor();
      await page.getByRole("columnheader", { name: "Trophies", exact: true }).waitFor({ state: "detached" });
      await browser.send("Emulation.setDeviceMetricsOverride", {
        width: 780, height: 590, deviceScaleFactor: 1, mobile: false,
      });
      try {
        const from = await page.getByRole("textbox", { name: "From (UTC)", exact: true }).boundingBox();
        const to = await page.getByRole("textbox", { name: "To (UTC)", exact: true }).boundingBox();
        assert.equal(from.y, to.y);
        assert.ok(from.x < to.x);
      } finally {
        await browser.send("Emulation.clearDeviceMetricsOverride");
      }
      await select(page, "Filter by game mode", "Brawl Ball");
      await page.getByText("1 match", { exact: true }).waitFor();
      assert.equal(await page.getByRole("cell", { name: "Nita", exact: true }).count(), 0);
      await select(page, "Filter by game mode", "Unrecorded");
      await page.getByText("27 matches", { exact: true }).waitFor();
      await select(page, "Filter by game mode", "All game modes");
      await select(page, "Filter by account", "#AAA");
      await page.getByText("2 matches", { exact: true }).waitFor();
      await select(page, "Filter by account", "Unassigned");
      await page.getByText("26 matches", { exact: true }).waitFor();
      await select(page, "Filter by account", "All accounts");
      await page.getByText("29 matches", { exact: true }).waitFor();
      await page
        .getByRole("group", { name: "History view" })
        .getByRole("button", { name: "Brawlers", exact: true })
        .click();
      const groups = page.getByRole("list", { name: "Brawler statistics" });
      await groups.waitFor();
      assert.equal(
        await groups.locator("article").first().getAttribute("aria-label"),
        "Shelly",
      );
      const shelly = page.getByRole("article", { name: "Shelly", exact: true });
      await shelly.getByText("1 unknown result", { exact: true }).waitFor();
      assert.deepEqual(
        (await shelly.locator("dd").allTextContents()).map((value) =>
          value.trim(),
        ),
        ["2", "1", "0", "100%"],
      );
      await select(page, "Sort brawlers", "Recently played");
      await page.waitForFunction(
        () =>
          document
            .querySelector(".history-brawlers article")
            ?.getAttribute("aria-label") === "Nita",
      );
      await select(page, "Sort brawlers", "Win rate");
      await page.waitForFunction(
        () =>
          document
            .querySelector(".history-brawlers article")
            ?.getAttribute("aria-label") === "Shelly",
      );
      await page.getByLabel("Filter by brawler", { exact: true }).fill("nita");
      await page.getByText("1 match", { exact: true }).waitFor();
      assert.equal(await groups.locator("article").count(), 1);
      await page.getByLabel("Filter by brawler", { exact: true }).fill("");
      await page.getByLabel("To (UTC)", { exact: true }).fill("2026-01-01");
      await page.getByText("No matches for these filters.").waitFor();
      await page
        .getByRole("button", { name: "Clear filters", exact: true })
        .click();
      assert.equal(
        await page.getByLabel("To (UTC)", { exact: true }).inputValue(),
        "",
      );
      assert.equal(
        await page
          .getByLabel("Filter by brawler", { exact: true })
          .evaluate((element) => element === document.activeElement),
        true,
      );
      await select(page, "Sort brawlers", "Name");
      await page.getByText("29 matches").waitFor();
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".history-brawlers article").length === 24,
      );
      assert.equal(
        await groups.locator("article").first().getAttribute("aria-label"),
        "Custom 01",
      );
      const results = page.getByRole("region", { name: "History results" });
      await results.evaluate(el => { el.scrollTop = el.scrollHeight; });
      assert.ok(await results.evaluate(el => el.scrollTop > 0));
      const footer = await page.locator(".history-footer").boundingBox();
      const pageBounds = await page.locator(".history-page").boundingBox();
      assert.ok(Math.abs(footer.y + footer.height - pageBounds.y - pageBounds.height) < 1);
      insert.run("2026-01-05T12:00:00Z", "New brawler", "win", 10, "play");
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await page.getByText("Page 2 of 2").waitFor();
      assert.equal(await results.evaluate(el => el.scrollTop), 0);
      await page.getByRole("group", { name: "History view" })
        .getByRole("button", { name: "Brawlers", exact: true }).click();
      await page.getByRole("article", { name: "Unknown brawler" }).getByText("1 draw", { exact: true }).waitFor();
      assert.equal(await groups.locator("article").count(), 4);
      await page
        .getByRole("article", { name: "Unknown brawler" })
        .getByText("Last played —", { exact: true })
        .waitFor();
      assert.equal(
        await page.getByRole("article", { name: "New brawler" }).count(),
        0,
      );
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByText("30 matches").waitFor();
      await select(page, "Sort brawlers", "Win rate");
      await page.getByRole("article", { name: "Custom 01", exact: true }).getByText("<1s recorded", { exact: true }).waitFor();
      assert.equal(await page.getByRole("article", { name: "Custom 02", exact: true }).getByText(/recorded$/).count(), 0);
      await page.getByRole("article", { name: "Shelly", exact: true }).getByText("1m 30s recorded", { exact: true }).waitFor();
      if (process.env.ALYP_TEST_SCREENSHOT)
        await page.screenshot({
          path: process.env.ALYP_TEST_SCREENSHOT.replace(
            /\.png$/,
            "-brawler-history.png",
          ),
        });
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].setSize(780, 540),
      );
      await select(page, "Sort brawlers", "Name");
      assert.equal(
        await page
          .locator(".history-page")
          .evaluate((element) => element.scrollWidth <= element.clientWidth),
        true,
      );
      await page
        .getByRole("group", { name: "History view" })
        .getByRole("button", { name: "Matches", exact: true })
        .click();
      await page
        .getByRole("columnheader", { name: "Result", exact: true })
        .waitFor();
      const matchFor = (name) => page.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
      await matchFor("Custom 01").getByRole("cell", { name: "<1s", exact: true }).waitFor();
      assert.equal(await matchFor("Custom 02").getByRole("cell").last().textContent(), "—");
      assert.equal(
        await page.getByRole("list", { name: "Brawler statistics" }).count(),
        0,
      );
      const midnight = db.prepare("INSERT INTO matches(ended,brawler,outcome,seconds,mode,run) VALUES (?,'Midnight','win',30,'play','night')");
      midnight.run("2026-07-02T01:59:59.999999+02:00");
      midnight.run("2026-07-01 23:30:00");
      midnight.run("2026-07-02T00:00:00Z");
      await page.getByLabel("From (UTC)", { exact: true }).fill("2026-07-01");
      await page.getByLabel("To (UTC)", { exact: true }).fill("2026-07-01");
      await page.getByText("2 matches", { exact: true }).waitFor();
      await page.getByRole("cell", { name: "1 Jul 2026, 23:59:59", exact: true }).waitFor();
      await page.getByRole("cell", { name: "1 Jul 2026, 23:30:00", exact: true }).waitFor();
      const views = page.getByRole("group", { name: "History view" });
      await views.getByRole("button", { name: "Sessions", exact: true }).click();
      await page.getByRole("columnheader", { name: "First match (UTC)", exact: true }).waitFor();
      assert.equal(await page.getByRole("columnheader", { name: "Session", exact: true }).count(), 0);
      const session = page.locator("tbody tr").first();
      assert.equal(await session.getByRole("cell").first().textContent(), "1 Jul 2026, 23:30:00");
      assert.equal(await session.getByRole("cell").last().textContent(), "1m");
      await views.getByRole("button", { name: "Brawlers", exact: true }).click();
      await page.getByRole("article", { name: "Midnight" }).getByText("7/1/2026, 11:59:59 PM UTC").waitFor();
      const pylaHistory = path.join(folder, "match_history.csv");
      const basicRow = "date_time,brawler_name,result\n2026-07-01T19:01:00Z,Barley,victory\n";
      const fullRow = "date_time,brawler_name,result,current_trophies,trophy_delta,new_winstreak,playstyle_name,power_level\n"
        + "2026-07-01T19:01:00Z,Barley,victory,420,8,3,Support,11\n";
      for (const [contents, message] of [
        [basicRow, "Imported 1 match."],
        [fullRow, "Updated details for 1 match."],
        [fullRow, "No new matches in this file."],
      ]) {
        await writeFile(pylaHistory, contents);
        await page.getByRole("button", { name: "Import Pyla history", exact: true }).click();
        const picker = page.getByRole("dialog", { name: "Import Pyla history", exact: true });
        await picker.getByLabel("File name", { exact: true }).fill(pylaHistory);
        await picker.getByRole("button", { name: "Open", exact: true }).click();
        await page.getByText(message, { exact: true }).waitFor();
        const barley = page.getByRole("article", { name: "Barley", exact: true });
        await barley.waitFor();
        assert.equal(await barley.getByText("0s recorded", { exact: true }).count(), 0);
      }
      await views.getByRole("button", { name: "Matches", exact: true }).click();
      const details = page.getByRole("button", { name: "View Pyla match details for Barley", exact: true });
      await page.getByText("≈+8", { exact: true }).waitFor();
      await details.click();
      const match = page.getByRole("dialog", { name: "Pyla match details", exact: true });
      for (const text of ["Estimated trophy change", "+8", "420", "Support", "11"]) {
        await match.getByText(text, { exact: true }).waitFor();
      }
      if (process.env.ALYP_TEST_SCREENSHOT) {
        await page.screenshot({ path: process.env.ALYP_TEST_SCREENSHOT.replace(/\.png$/, "-pyla-match.png") });
      }
      await page.keyboard.press("Escape");
      await match.waitFor({ state: "detached" });
      assert.equal(await details.evaluate(button => document.activeElement === button), true);
      const sample = db.prepare("INSERT INTO matches(ended,run,brawler,outcome) VALUES(?,'a','Jessie','win')");
      const trophies = db.prepare("INSERT INTO match_trophies VALUES(?,?,?)");
      for (const [index, day] of ["2026-01-01", "2026-01-12", "2026-01-31", "2026-02-04", "2026-02-11"].entries()) {
        trophies.run(sample.run(day).lastInsertRowid, 100 + index * 5, 105 + index * 5);
      }
      await page.getByRole("button", { name: "Trophy history", exact: true }).click();
      await select(page, "Player account", "#AAA");
      await select(page, "Brawler trophy history", "Jessie");
      for (const [label, count] of [["7 days", 2], ["30 days", 4], ["All", 5]]) {
        await chart.getByRole("button", { name: label, exact: true }).click();
        assert.deepEqual(await chart.locator(".trophy-summary dd").allTextContents(), [String(count), "+" + count * 5]);
      }
      assert.deepEqual(errors, []);
    } finally {
      if (app) await app.close();
      db.close();
      await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  },
);
