export const sessionLabels = new Map([
  ["starting", "Starting"],
  ["menu", "In menus"],
  ["selection", "Selection confirmed"],
  ["waiting-game", "Waiting for game"],
  ["waiting-lobby", "Waiting for lobby"],
  ["waiting-input", "Input suspended"],
  ["waiting-player", "Locating player"],
  ["match-intro", "Waiting for match to start"],
  ["returning-lobby", "Returning to lobby"],
  ["respawning", "Waiting to respawn"],
  ["reconnecting", "Reconnecting"],
  ["recovering-capture", "Restarting capture"],
  ["playing", "Playing"],
  ["paused", "Paused"],
  ["stopping", "Stopping"],
  ["complete", "Queue complete"],
]);
export const interruptionPhases = new Set([
  "waiting-game", "waiting-lobby", "waiting-input", "reconnecting", "recovering-capture",
]);
export const resultPhases = new Set(["complete", "complete-away", "time-limit"]);

export function sessionSnapshot(status, page) {
  const hideAction = page !== "session" && status.active && status.phase === "playing"
    && !status.failed && !status.paused && !status.selection;
  return JSON.stringify({
    ...status,
    state: hideAction ? undefined : status.state,
    queue: status.queue_revision ? undefined : status.queue,
    recording: page === "logs" ? status.recording : undefined,
  });
}
