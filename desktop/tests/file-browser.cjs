const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdir, mkdtemp, writeFile, readFile, readdir, rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { FileBrowser, saveFile } = require("../file-browser.cjs");

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "alyp-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, browser: new FileBrowser([{ name: "Home", path: root }]) };
}
test("an interrupted export preserves the selected file and removes its temporary output", async (t) => {
  const { root } = await fixture(t);
  const target = path.join(root, "capture.jpg");
  await writeFile(target, "previous");
  async function* interrupted() {
    yield Buffer.from("partial");
    throw Error("write interrupted");
  }
  await assert.rejects(saveFile(target, interrupted()), /write interrupted/);
  assert.equal(await readFile(target, "utf8"), "previous");
  assert.deepEqual(await readdir(root), ["capture.jpg"]);
  await saveFile(target, Buffer.from("replacement"));
  assert.equal(await readFile(target, "utf8"), "replacement");
  assert.deepEqual(await readdir(root), ["capture.jpg"]);
});

test("file browsing filters extensions, sorts folders and preserves Unicode paths", async (t) => {
  const { root, browser } = await fixture(t);
  await mkdir(path.join(root, "Profiles"));
  await writeFile(path.join(root, "device 10.TOML"), "ten");
  await writeFile(path.join(root, "device 2.toml"), "two");
  await writeFile(path.join(root, "écran.png"), "image");
  await writeFile(path.join(root, "unrelated.txt"), "keep");
  assert.equal(
    (await browser.options("save", path.join(root, "missing"))).directory,
    root,
  );
  const listing = await browser.list(root, "profile");
  assert.deepEqual(
    listing.entries.map((item) => item.name),
    ["Profiles", "device 2.toml", "device 10.TOML"],
  );
  assert.equal(
    (await browser.list("Profiles", "image", root)).directory,
    path.join(root, "Profiles"),
  );
  const image = await browser.resolve(root, "écran.png", "image", "open");
  assert.deepEqual(image, { path: path.join(root, "écran.png"), exists: true });
  assert.deepEqual(await browser.resolve(root, "Profiles", "profile", "open"), {
    directory: path.join(root, "Profiles"),
  });
  assert.equal(
    await readFile(path.join(root, "unrelated.txt"), "utf8"),
    "keep",
  );
});
test("file resolution distinguishes new and existing targets without writing them", async (t) => {
  const { root, browser } = await fixture(t);
  const target = path.join(root, "new profile.toml");
  assert.deepEqual(
    await browser.resolve(root, "new profile", "profile", "save"),
    { path: target, exists: false },
  );
  await assert.rejects(readFile(target), { code: "ENOENT" });
  await writeFile(target, "original");
  assert.deepEqual(await browser.resolve(root, target, "profile", "save"), {
    path: target,
    exists: true,
  });
  assert.equal(await readFile(target, "utf8"), "original");
  await assert.rejects(
    browser.resolve(root, "missing.toml", "profile", "open"),
    /does not exist/,
  );
  await assert.rejects(
    browser.resolve(root, "invalid.exe", "profile", "save"),
    /Choose a .toml/,
  );
  await assert.rejects(
    browser.resolve(root, "missing/target.toml", "profile", "save"),
    /destination folder/,
  );
});
test("a remembered folder replaced by a file falls back to an accessible location", async (t) => {
  const { root, browser } = await fixture(t);
  const previous = path.join(root, "Profiles");
  await writeFile(previous, "moved");
  assert.equal((await browser.options("openProfile", previous)).directory, root);
});
test("folder creation rejects paths and invalid selections", async (t) => {
  const { root, browser } = await fixture(t);
  const directory = await browser.create(root, "Portable profiles");
  assert.equal(directory, path.join(root, "Portable profiles"));
  assert.deepEqual((await browser.list(directory, "profile")).entries, []);
  for (const name of ["../escape", "..", "C:escape", "sub/folder", ""])
    await assert.rejects(browser.create(root, name));
  for (const kind of ["unknown", "__proto__", "toString"])
    await assert.rejects(browser.list(root, kind), /Unknown file type/);
  await assert.rejects(browser.options("__proto__"), /Unknown file selection/);
  await assert.rejects(
    browser.resolve(root, "bad\0.toml", "profile", "save"),
    /valid file path/,
  );
});
