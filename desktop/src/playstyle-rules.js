import { rosterKey } from "../roster.cjs";

const playstyleNames = new Map([
  ["balanced", "Balanced"],
  ["support", "Support"],
  ["survive", "Survival"],
  ["custom", "Custom"],
]);

export function styleOptions(library) {
  return [...playstyleNames, ...Object.keys(library ?? {}).map(name => ["pyla:" + name, name])];
}

export function styleName(key) {
  return playstyleNames.get(key) ?? key.slice(5);
}

export function assignedStyle(overrides, name) {
  const key = rosterKey(name ?? "");
  return overrides && Object.hasOwn(overrides, key) ? overrides[key] : undefined;
}

export function entryStyle(doc, entry) {
  if (!doc?.default_playstyle && !Object.keys(doc?.brawler_playstyles ?? {}).length) return entry.style ?? "balanced";
  return assignedStyle(doc.brawler_playstyles, entry.brawler) ?? doc.default_playstyle ?? "balanced";
}

export function styleRules(doc) {
  if (doc.default_playstyle || Object.keys(doc.brawler_playstyles ?? {}).length) {
    return { base: doc.default_playstyle || "balanced", overrides: doc.brawler_playstyles ?? {} };
  }
  const rows = doc.queue ?? [];
  const first = rows[0]?.style ?? "balanced";
  const base = rows.length > 1 && rows.every(row => (row.style ?? "balanced") === first)
    ? first : rows.find(row => !row.brawler?.trim())?.style ?? "balanced";
  const overrides = new Map();
  for (const row of rows) {
    const key = rosterKey(row.brawler ?? "");
    const style = row.style ?? "balanced";
    if (key && style !== base && !overrides.has(key)) overrides.set(key, style);
  }
  return { base, overrides: Object.fromEntries(overrides) };
}

export function withStyleRules(doc, base, overrides) {
  const next = { ...doc, default_playstyle: base, brawler_playstyles: overrides };
  if (doc.queue) next.queue = doc.queue.map(({ style, ...row }) => row);
  return next;
}

export function assignStyle(doc, name, style) {
  const { base, overrides } = styleRules(doc);
  const key = rosterKey(name);
  const next = { ...overrides, [key]: style };
  if (!style) delete next[key];
  return withStyleRules(doc, base, next);
}
