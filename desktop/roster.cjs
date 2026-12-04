const playerTag = (value) =>
  typeof value === "string" ? value.trim().toUpperCase().replace(/^#/, "") : "";
const validTag = (tag) =>
  typeof tag === "string" && /^[0289PYLQGRJCUV]{3,20}$/.test(tag);
const validGoal = (goal) => Number.isSafeInteger(goal) && goal > 0;

function rosterKey(name) {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function standings(snapshot, profileTag) {
  const tag = playerTag(profileTag);
  const roster = !tag || tag === snapshot?.tag ? snapshot?.roster : null;
  return new Map((roster ?? []).map((row) => [rosterKey(row.name), row]));
}

function hasQueueTarget(row) {
  return row.matches > 0 || row.wins > 0 || row.trophies > 0;
}

function queueMoveLimit(rows) {
  const last = rows.at(-1);
  return last && !hasQueueTarget(last) ? rows.length - 1 : rows.length;
}

function trophyPositions(rows, stats) {
  return rows.flatMap((row, index) => {
    const trophies = stats.get(rosterKey(row.brawler ?? ""))?.trophies;
    return hasQueueTarget(row) && Number.isInteger(trophies)
      ? [{ index, trophies }]
      : [];
  });
}

function reorderByTrophies(rows, positions, direction, editing) {
  const ordered = [...positions].sort(
    (a, b) => direction * (a.trophies - b.trophies),
  );
  const result = [...rows];
  let selection = editing;
  for (const [slot, { index }] of ordered.entries()) {
    const position = positions[slot].index;
    result[position] = rows[index];
    if (editing === index) selection = position;
  }
  return { rows: result, selection };
}

module.exports = { playerTag, validTag, validGoal, rosterKey, standings, hasQueueTarget, queueMoveLimit, trophyPositions, reorderByTrophies };

