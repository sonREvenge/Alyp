const outcomes = new Map([
  ["win", { label: "Win", outcome: "win" }],
  ["loss", { label: "Loss", outcome: "loss" }],
  ["draw", { label: "Draw", outcome: "draw" }],
  ["trio-rank-1", { label: "Rank 1 (win)", outcome: "win" }],
  ["trio-rank-2", { label: "Rank 2 (win)", outcome: "win" }],
  ["trio-rank-3", { label: "Rank 3 (draw)", outcome: "draw" }],
  ["trio-rank-4", { label: "Rank 4 (loss)", outcome: "loss" }],
]);

export function matchResult(value) {
  const known = outcomes.get(value);
  if (known) return known;
  const rank = /^rank-(\d{1,2})$/.exec(value);
  if (rank) return { label: `Rank ${rank[1]}`, outcome: rank[1] === "1" ? "win" : "loss" };
  return { label: value && value !== "unknown" ? value : "Unknown" };
}

export function trophyChange(trophies, details) {
  const confirmed = Number.isSafeInteger(trophies?.before) && Number.isSafeInteger(trophies?.after);
  const amount = confirmed ? trophies.after - trophies.before : details?.trophy_delta;
  if (!Number.isSafeInteger(amount)) return null;
  const signed = amount > 0 ? "+" + amount : String(amount);
  return {
    label: confirmed ? signed : "≈" + signed,
    description: confirmed
      ? `${trophies.before} to ${trophies.after} trophies`
      : `Estimated change: ${signed} trophies`,
    direction: Math.sign(amount),
  };
}
