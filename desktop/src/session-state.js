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

export class PreviewClock {
  interval = 80;
  due = null;
  sample = null;
  alignToDisplay = false;

  next({ preview_cursor, timings }, cursor, started, now) {
    const repeated = preview_cursor && preview_cursor === cursor;
    const previous = this.sample;
    const continuous = previous && timings && previous.capture_started === timings.capture_started;
    if (repeated) {
      this.interval = Math.min(this.interval * 2, 250);
    } else {
      const frames = continuous && timings.used - previous.used;
      const elapsed = continuous && timings.sample_time - previous.sample_time;
      this.interval = frames > 0 && elapsed > 0
        ? Math.max(50, Math.min(250, elapsed * 1000 / frames))
        : 80;
      this.sample = timings;
    }
    const drift = this.due == null ? 0 : started - this.due;
    if (!continuous || repeated || this.interval >= 100) this.alignToDisplay = false;
    else if (drift > 20) this.alignToDisplay = true;
    const anchor = !repeated && continuous && Math.abs(drift) < this.interval / 2
      ? this.due : started;
    this.due = Math.max(now + 16, anchor + this.interval);
    return this.due;
  }
}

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
