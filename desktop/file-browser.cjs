const { opendir, readdir, stat, mkdir, mkdtemp, writeFile, rename, rm, rmdir } = require("node:fs/promises");
const path = require("node:path");
const names = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

const screenshotTypes = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["bmp", "image/bmp"],
  ["avif", "image/avif"],
]);

const kinds = {
  playstyle: { extensions: ["pyla"], description: "Pyla playstyle" },
  queue: {
    extensions: ["toml", "json"],
    description: "Alyp profile or Pyla queue",
  },
  profile: { extensions: ["toml"], description: "TOML profile" },
  image: {
    extensions: [...screenshotTypes.keys()],
    description: "Screenshot",
  },
  jpeg: { extensions: ["jpg", "jpeg"], description: "JPEG image" },
  csv: { extensions: ["csv"], description: "CSV file" },
  json: { extensions: ["json"], description: "JSON file" },
};
const commands = {
  loadQueue: { title: "Load queue", kind: "queue", mode: "open" },
  openProfile: { title: "Open profile", kind: "profile", mode: "open" },
  image: { title: "Open screenshot", kind: "image", mode: "open" },
  save: {
    title: "Export profile",
    kind: "profile",
    mode: "save",
    name: "profile.toml",
  },
  export: {
    title: "Export JPEG",
    kind: "jpeg",
    mode: "save",
    name: "capture.jpg",
  },
  importPylaStyle: { title: "Import playstyle", kind: "playstyle", mode: "open" },
  importPylaHistory: { title: "Import Pyla history", kind: "csv", mode: "open" },
  exportHistory: {
    title: "Export match history",
    kind: "csv",
    mode: "save",
    name: "match-history.csv",
  },
  exportLogs: {
    title: "Export session logs",
    kind: "json",
    mode: "save",
    name: "session-events.json",
  },
};
function text(value) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 4096 ||
    value.includes("\0")
  )
    throw Error("Enter a valid file path");
  return value;
}
function kindOf(kind) {
  if (typeof kind !== "string" || !Object.hasOwn(kinds, kind))
    throw Error("Unknown file type");
  return kinds[kind];
}
async function info(target) {
  try {
    return await stat(target);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
class FileBrowser {
  constructor(locations) {
    this.locations = locations.filter(
      (item, index) =>
        locations.findIndex((other) => other.path === item.path) === index,
    );
  }
  async options(command, previous) {
    if (typeof command !== "string" || !Object.hasOwn(commands, command))
      throw Error("Unknown file selection");
    const options = commands[command];
    const candidates = [
      previous,
      this.locations.find((item) => item.name === "Documents")?.path,
      ...this.locations.map((item) => item.path),
    ].filter(Boolean);
    let directory;
    for (const candidate of new Set(candidates)) {
      try {
        const handle = await opendir(candidate);
        await handle.close();
        directory = candidate;
        break;
      } catch {}
    }
    if (!directory) throw Error("No accessible starting folder");
    return {
      ...options,
      ...kindOf(options.kind),
      directory,
      locations: this.locations,
    };
  }
  async list(directory, kind, base) {
    directory = path.resolve(base || "", text(directory));
    const { extensions } = kindOf(kind);
    const entries = await readdir(directory, { withFileTypes: true });
    const rows = [];
    const links = [];
    function add(name, details) {
      if (!details) return;
      const folder = details.isDirectory();
      if (folder || (details.isFile() && extensions.includes(path.extname(name).slice(1).toLowerCase())))
        rows.push({ name, directory: folder });
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) links.push(entry.name);
      else add(entry.name, entry);
    }
    for (let i = 0; i < links.length; i += 32) {
      await Promise.all(links.slice(i, i + 32).map(async name => {
        let details;
        try {
          details = await info(path.join(directory, name));
        } catch {
          return;
        }
        add(name, details);
      }));
    }
    const parent = path.dirname(directory);
    return {
      directory,
      parent: parent === directory ? null : parent,
      entries: rows.sort(
        (a, b) =>
          Number(b.directory) - Number(a.directory) ||
          names.compare(a.name, b.name),
      ),
    };
  }
  async resolve(directory, name, kind, mode) {
    if (!["open", "save"].includes(mode)) throw Error("Unknown selection mode");
    const { extensions } = kindOf(kind);
    let target = path.resolve(text(directory), text(name));
    let details = await info(target);
    if (details?.isDirectory()) return { directory: target };
    if (mode === "save" && !path.extname(target)) {
      target += "." + extensions[0];
      details = await info(target);
    }
    if (!extensions.includes(path.extname(target).slice(1).toLowerCase()))
      throw Error(
        "Choose a " +
          extensions.map((extension) => "." + extension).join(" or ") +
          " file",
      );
    if (details && !details.isFile()) throw Error("Choose a regular file");
    if (mode === "open" && !details) throw Error("This file does not exist");
    if (mode === "save" && !(await info(path.dirname(target)))?.isDirectory())
      throw Error("The destination folder does not exist");
    return { path: target, exists: !!details };
  }
  async create(directory, name) {
    text(name);
    if (/[\\/:]/.test(name) || [".", ".."].includes(name))
      throw Error("Enter a folder name without a path");
    const target = path.resolve(text(directory), name);
    await mkdir(target);
    return target;
  }
}
async function saveFile(target, data) {
  const directory = await mkdtemp(path.join(path.dirname(target), ".alyp-"));
  const temporary = path.join(directory, "pending");
  try {
    await writeFile(temporary, data);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
    await rmdir(directory);
  }
}

module.exports = { FileBrowser, saveFile, screenshotTypes };
