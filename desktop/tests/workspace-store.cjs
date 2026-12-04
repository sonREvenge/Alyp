const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, writeFile, readFile, rm } = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const os = require("node:os");
const { WorkspaceStore } = require("../workspace-store.cjs");

async function fixture(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "alyp-state-"));
  const stores = [];
  t.after(async () => {
    for (const store of stores) await store.close({ discard: true });
    await rm(folder, { recursive: true, force: true });
  });
  const create = () => {
    const store = new WorkspaceStore(folder, { delay: 60000 });
    stores.push(store);
    return store;
  };
  return { folder, create };
}
function worker(folder, role) {
  const script = `
    const { WorkspaceStore } = require(process.argv[3]);
    (async () => {
      const store = new WorkspaceStore(process.argv[1], { delay: 60000 });
      await store.read();
      for (let index=0; index<30; index++) {
        store.stage(process.argv[2]==='profile' ? {profile:'profile-'+index,name:'name-'+index} : {fileDirectory:'folder-'+index});
        await store.flush();
      }
      await store.close();
    })().catch(error => { console.error(error); process.exitCode=1; });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        script,
        folder,
        role,
        path.resolve(__dirname, "../workspace-store.cjs"),
      ],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
    );
    let error = "";
    child.stderr.on("data", (chunk) => (error += chunk));
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(Error(error)),
    );
  });
}
test("workspace imports JSON once, preserves malformed profile text and keeps its recovery copy", async (t) => {
  const { folder, create } = await fixture(t);
  const previous = {
    profile: "unfinished = [",
    name: "Draft",
    fileDirectory: folder,
  };
  const legacy = path.join(folder, "workspace.json");
  await writeFile(legacy, JSON.stringify(previous));
  const first = create();
  assert.deepEqual(await first.read(), previous);
  first.stage({ profile: "latest draft" });
  await first.close();
  await writeFile(
    legacy,
    JSON.stringify({ profile: "older file", name: "Older" }),
  );
  const second = create();
  assert.equal((await second.read()).profile, "latest draft");
  assert.equal((await second.read()).name, "Draft");
  assert.equal(
    JSON.parse(await readFile(legacy, "utf8")).profile,
    "older file",
  );
});
test("selected settings include pending edits and values committed by another window", async (t) => {
  const { create } = await fixture(t);
  const first = create();
  first.stage({ pushTag: "PPY", profile: "old profile" });
  await first.flush();
  const second = create();
  second.stage({ pushGoal: "500" });
  await second.flush();
  first.stage({ pushTag: "QQQ", profile: "unfinished edit" });
  assert.deepEqual(await first.read("pushTag", "pushGoal", "pushRoster"), { pushTag: "QQQ", pushGoal: "500" });
  assert.deepEqual(await second.read("pushTag"), { pushTag: "PPY" });
  await first.flush();
  assert.deepEqual(await second.read("pushTag"), { pushTag: "QQQ" });
});

test("close flushes the latest buffered edit and discard leaves the stored profile intact", async (t) => {
  const { create } = await fixture(t);
  const first = create();
  await first.read();
  for (let i = 0; i < 100; i++)
    first.stage({ profile: "edit-" + i, name: "Draft" });
  await first.close();
  const second = create();
  assert.equal((await second.read()).profile, "edit-99");
  second.stage({ profile: "discarded" });
  await second.close({ discard: true });
  assert.equal((await create().read()).profile, "edit-99");
});
test("closing an unchanged window cannot overwrite a newer profile from another window", async (t) => {
  const { create } = await fixture(t);
  const original = create();
  original.stage({ profile: "first", name: "First" });
  await original.flush();
  const idle = create();
  const snapshot = await idle.read();
  original.stage({ profile: "second", name: "Second" });
  await original.flush();
  await idle.read();
  idle.stage({ fileDirectory: "new folder" });
  idle.stage(snapshot);
  await idle.close();
  const saved = await original.read();
  assert.deepEqual(saved, {
    profile: "second",
    name: "Second",
    fileDirectory: "new folder",
  });
});
test("forgetting a credential clears a newer value saved by another window", async (t) => {
  const { create } = await fixture(t);
  const first = create();
  const second = create();
  first.stage({ pushKey: "", discordToken: "" });
  await first.flush();
  second.stage({
    pushKey: "encrypted:fixture-key",
    discordToken: "encrypted:fixture-discord",
    telegramToken: "encrypted:fixture-telegram",
  });
  await second.flush();
  assert.equal((await first.read("pushKey")).pushKey, "encrypted:fixture-key");
  first.stage({ pushKey: "", discordToken: "" }, { force: true });
  await first.close();
  assert.deepEqual(await create().read(), {
    pushKey: "",
    discordToken: "",
    telegramToken: "encrypted:fixture-telegram",
  });
});
test(
  "independent processes merge profile and folder changes transactionally",
  { timeout: 15000 },
  async (t) => {
    const { folder, create } = await fixture(t);
    await writeFile(
      path.join(folder, "workspace.json"),
      JSON.stringify({
        profile: "legacy",
        name: "Legacy",
        fileDirectory: "legacy folder",
      }),
    );
    await Promise.all([worker(folder, "profile"), worker(folder, "folder")]);
    assert.deepEqual(await create().read(), {
      profile: "profile-29",
      name: "name-29",
      fileDirectory: "folder-29",
    });
  },
);
test("failed writes roll back a whole edit and preserve the newest values for retry", async (t) => {
  const { folder, create } = await fixture(t);
  const store = create();
  store.stage({ profile: "original", name: "Original" });
  await store.flush();
  const db = new DatabaseSync(path.join(folder, "workspace.sqlite3"));
  try {
    db.exec(
      "CREATE TRIGGER deny_name BEFORE UPDATE ON workspace WHEN NEW.key='name' BEGIN SELECT RAISE(ABORT,'test write blocked'); END",
    );
    store.stage({ profile: "failed", name: "Failed" });
    await assert.rejects(store.flush(), /test write blocked/);
    assert.equal(
      db.prepare("SELECT value FROM workspace WHERE key='profile'").get().value,
      "original",
    );
    assert.equal(
      db.prepare("SELECT value FROM workspace WHERE key='name'").get().value,
      "Original",
    );
    store.stage({ profile: "retried", name: "Retried" });
    db.exec("DROP TRIGGER deny_name");
    await store.flush();
    assert.deepEqual(await store.read(), {
      profile: "retried",
      name: "Retried",
    });
  } finally {
    db.close();
  }
});
test("corrupt legacy data stays available and invalid updates do not erase valid state", async (t) => {
  const { folder, create } = await fixture(t);
  const legacy = path.join(folder, "workspace.json");
  await writeFile(legacy, "{unfinished");
  const store = create();
  assert.deepEqual(await store.read(), {});
  store.stage({ profile: "valid", name: "Valid" });
  assert.throws(
    () => store.stage({ profile: "wrong", name: 42 }),
    /Invalid workspace/,
  );
  await store.close();
  assert.equal((await create().read()).profile, "valid");
  assert.equal(await readFile(legacy, "utf8"), "{unfinished");
});
