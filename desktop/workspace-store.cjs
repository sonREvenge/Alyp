const { mkdir, readFile } = require("node:fs/promises");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const limits = {
  profile: 1024 * 1024,
  name: 256,
  displayName: 48,
  fileDirectory: 32768,
  theme: 32,
  sidebarDancer: 1,
  pushTag: 21,
  pushGoal: 16,
  pushOrder: 7,
  pushKey: 16384,
  pushRoster: 65536,
  device: 512,
  deviceAddress: 512,
  discordOwner: 20,
  discordGuild: 20,
  telegramOwner: 20,
  discordToken: 4096,
  telegramToken: 4096,
  discordGoalAlerts: 1,
  discordFailureAlerts: 1,
  discordReportMinutes: 2,
  telegramGoalAlerts: 1,
  telegramFailureAlerts: 1,
  telegramReportMinutes: 2,
};
function valid(key, value) {
  return (
    Object.hasOwn(limits, key) &&
    typeof value === "string" &&
    (!["discordToken", "telegramToken"].includes(key) || value === "" || value.startsWith("encrypted:")) &&
    value.length <= limits[key]
  );
}

class WorkspaceStore {
  constructor(folder, { delay = 500, onError = () => {} } = {}) {
    this.folder = folder;
    this.delay = delay;
    this.onError = onError;
    this.pending = {};
    this.seen = {};
    this.opening = null;
    this.db = null;
    this.writes = Promise.resolve();
    this.timer = null;
    this.closed = false;
    this.discarded = false;
  }
  async open() {
    if (this.closed) throw Error("The workspace is closed");
    if (!this.opening)
      this.opening = this.initialize().catch((error) => {
        this.opening = null;
        throw error;
      });
    return this.opening;
  }
  async initialize() {
    await mkdir(this.folder, { recursive: true });
    const db = new DatabaseSync(path.join(this.folder, "workspace.sqlite3"));
    try {
      db.exec(
        "PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS workspace (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      db.exec("CREATE TABLE IF NOT EXISTS player_rosters (tag TEXT PRIMARY KEY, snapshot TEXT NOT NULL)");
      const imported = db.prepare(
        "SELECT 1 FROM workspace WHERE key='_imported'",
      );
      if (!imported.get()) {
        let previous = {};
        try {
          previous = JSON.parse(
            await readFile(path.join(this.folder, "workspace.json"), "utf8"),
          );
        } catch (error) {
          if (error.code !== "ENOENT" && !(error instanceof SyntaxError))
            throw error;
        }
        if (!imported.get()) {
          try {
            db.exec("BEGIN IMMEDIATE");
            if (!imported.get()) {
              const insert = db.prepare(
                "INSERT OR IGNORE INTO workspace(key,value) VALUES(?,?)",
              );
              for (const [key, value] of Object.entries(previous || {}))
                if (valid(key, value)) insert.run(key, value);
              insert.run("_imported", "1");
            }
            db.exec("COMMIT");
          } catch (error) {
            if (db.isTransaction) db.exec("ROLLBACK");
            if (error.errcode !== 5 || !imported.get()) throw error;
          }
        }
      }
      const values = this.values(db);
      this.seen = { ...values, ...this.seen };
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  values(db, keys = []) {
    const where = keys.length ? " WHERE key IN (" + keys.map(() => "?").join(",") + ")" : "";
    return Object.fromEntries(
      db
        .prepare("SELECT key,value FROM workspace" + where)
        .all(...keys)
        .filter((row) => valid(row.key, row.value))
        .map((row) => [row.key, row.value]),
    );
  }
  async read(...keys) {
    const db = await this.open();
    const values = this.values(db, keys);
    if (!keys.length) return { ...values, ...this.pending };
    for (const key of keys) {
      if (Object.hasOwn(this.pending, key)) values[key] = this.pending[key];
    }
    return values;
  }
  async readRoster(tag) {
    const db = await this.open();
    return db.prepare("SELECT snapshot FROM player_rosters WHERE tag=?").get(tag)?.snapshot;
  }
  stage(values, { force = false } = {}) {
    if (this.closed || this.discarded) throw Error("The workspace is closed");
    const patch = {};
    for (const [key, value] of Object.entries(values)) {
      if (!valid(key, value)) throw Error("Invalid workspace value for " + key);
      if (force || this.seen[key] !== value) patch[key] = value;
    }
    if (!Object.keys(patch).length) return;
    this.seen = { ...this.seen, ...patch };
    this.pending = { ...this.pending, ...patch };
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush().catch(this.onError), this.delay);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this.writes = this.writes
      .catch(() => {})
      .then(async () => {
        if (this.discarded || !Object.keys(this.pending).length) return;
        const db = await this.open();
        if (this.discarded) return;
        const patch = this.pending;
        db.exec("BEGIN IMMEDIATE");
        try {
          if (Object.hasOwn(patch, "pushRoster")) {
            const save = db.prepare("INSERT OR REPLACE INTO player_rosters(tag,snapshot) VALUES(?,?)");
            const previous = db.prepare("SELECT value FROM workspace WHERE key='pushRoster'").get()?.value;
            for (const raw of [previous, patch.pushRoster]) {
              if (!raw) continue;
              let snapshot;
              try { snapshot = JSON.parse(raw); } catch { continue; }
              if (typeof snapshot?.tag === "string" &&
                  /^[0289PYLQGRJCUV]{3,20}$/.test(snapshot.tag) && Array.isArray(snapshot.roster))
                save.run(snapshot.tag, raw);
            }
          }
          const insert = db.prepare(
            "INSERT INTO workspace(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          );
          for (const [key, value] of Object.entries(patch))
            insert.run(key, value);
          db.exec("COMMIT");
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
        for (const [key, value] of Object.entries(patch))
          if (this.pending[key] === value) delete this.pending[key];
      });
    return this.writes;
  }
  async close({ discard = false } = {}) {
    clearTimeout(this.timer);
    if (discard) {
      this.discarded = true;
      this.pending = {};
    }
    if (this.closed) return;
    if (discard) await this.writes.catch(() => {});
    else await this.flush();
    this.closed = true;
    if (this.opening) await this.opening.catch(() => {});
    this.db?.close();
    this.db = null;
  }
}
module.exports = { WorkspaceStore };
