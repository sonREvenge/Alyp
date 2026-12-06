import { packager } from "@electron/packager";
import { cp, writeFile, readFile, readdir, rename, mkdtemp, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = fileURLToPath(new URL(".", import.meta.url));
const root = path.resolve(here, "..");
const build = path.join(root, "build");
const dist = process.env.ALYP_DIST_DIR || path.join(root, "dist");
const mac = process.argv.includes("--mac");
await mkdir(build, { recursive: true });
const stage = await mkdtemp(path.join(build, "electron-app-"));
const source = path.join(stage, "app");
try {
  await mkdir(source);
  for (const file of [
    "main.cjs",
    "engine.cjs",
    "file-browser.cjs",
    "workspace-store.cjs",
    "roster.cjs",
    "release-notice.cjs",
    "themes.cjs",
    "preload.cjs",
    "icon.ico",
    "out",
    "ui/LICENSE",
  ])
    await cp(path.join(here, file), path.join(source, file), {
      recursive: true,
    });
  const manifest = JSON.parse(
    await readFile(path.join(here, "package.json"), "utf8"),
  );
  await writeFile(
    path.join(source, "package.json"),
    JSON.stringify({
      name: manifest.name,
      productName: "Alyp",
      version: manifest.version,
      main: "main.cjs",
    }),
  );
  const [bundle] = await packager({
    dir: source,
    out: path.join(stage, "packed"),
    tmpdir: false,
    name: "Alyp",
    executableName: mac ? "Alyp" : "alyp-ui",
    icon: mac ? process.env.ALYP_MAC_ICON : path.join(here, "icon.ico"),
    platform: mac ? "darwin" : "win32",
    arch: mac ? process.arch : "x64",
    appBundleId: "com.alyp.desktop",
    extendInfo: mac ? { LSMinimumSystemVersion: "15.0" } : undefined,
    electronVersion: manifest.devDependencies.electron,
    prune: false,
    asar: true,
    win32metadata: { ProductName: "Alyp", FileDescription: "Alyp" },
  });
  if (mac) {
    await mkdir(dist, { recursive: true });
    await rename(path.join(bundle, "Alyp.app"), path.join(dist, "Alyp.app"));
  } else {
    const locales = path.join(bundle, "locales");
    for (const name of await readdir(locales))
      if (name.endsWith(".pak") && name !== "en-US.pak") await rm(path.join(locales, name));
    const destination = path.join(dist, "Alyp");
    await mkdir(destination, { recursive: true });
    for (const name of await readdir(bundle)) {
      const from = path.join(bundle, name);
      const to = path.join(destination, name);
      try {
        await rename(from, to);
      } catch (error) {
        if (!["EXDEV", "EEXIST", "ENOTEMPTY", "EPERM"].includes(error.code)) throw error;
        await cp(from, to, { recursive: true });
      }
    }
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}
