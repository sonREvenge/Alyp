import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Download, Monitor } from "lucide-react";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";

const emptyPreview = { image: null, cursor: null, status: null };

export function createPreview() {
  let snapshot = emptyPreview;
  const listeners = new Set();
  function publish(next) {
    if (snapshot === next) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(status) {
      const { image, preview_cursor: cursor } = status;
      const replaceFrame = image || cursor === null;
      publish({
        status,
        image: replaceFrame ? image || null : snapshot.image,
        cursor: replaceFrame ? cursor ?? null : snapshot.cursor,
      });
    },
    clear: () => publish(emptyPreview),
  };
}

export function Debug({ openDashboard, preview, status: session, statusError, task, api, showTimings, setShowTimings }) {
  const { image, status } = useSyncExternalStore(preview.subscribe, preview.getSnapshot);
  const current = status ?? session;
  const imageSource = useMemo(() => image && "data:image/jpeg;base64," + image, [image]);
  const live = !statusError && (current.frame_live ?? Boolean(current.active && !current.paused));
  const name = live ? "Latest game frame" : "Last captured frame";
  const timings = live && current.timings;
  const [rates, setRates] = useState(null);
  const counters = useRef(null);
  const displayed = useRef(0);
  counters.current = timings || null;
  useEffect(() => {
    if (!live) {
      setRates(null);
      return;
    }
    const sample = () => ({
      time: performance.now(),
      engineTime: counters.current?.sample_time,
      captureStarted: counters.current?.capture_started,
      shown: displayed.current,
      source: counters.current?.captured != null ? "total" : counters.current?.capture,
      captured:
        counters.current?.captured ?? (counters.current?.capture === "video"
          ? counters.current?.decoded
          : counters.current?.used),
      processed: counters.current?.used,
    });
    let previous = sample();
    const timer = setInterval(() => {
      const next = sample();
      const rate = (key, elapsed) => {
        const delta = next[key] - previous[key];
        if (!Number.isFinite(delta) || delta < 0) return null;
        if (delta === 0) return 0;
        return elapsed > 0 ? Math.round(delta / elapsed) : null;
      };
      const elapsed = (next.time - previous.time) / 1000;
      const measured = next.engineTime != null && previous.engineTime != null
        ? next.engineTime - previous.engineTime : elapsed;
      const continuous = next.captureStarted === previous.captureStarted;
      setRates({
        preview: rate("shown", elapsed),
        capture: continuous && next.source === previous.source ? rate("captured", measured) : null,
        processing: continuous ? rate("processed", measured) : null,
      });
      previous = next;
    }, 1000);
    return () => clearInterval(timer);
  }, [live, current.queue_revision]);
  return (
    <section className="page debug-page">
      <h1>Debug</h1>
      <figure className="debug-capture">
        <figcaption className="tools spread">
          <strong>{image ? name : "Game preview"}</strong>
          {image && (
            <IconButton
              icon={Download}
              label="Export JPEG"
              onClick={() => task(() => api("export", { jpeg: image }))}
            />
          )}
        </figcaption>
        {image ? (
          <img
            alt={name}
            decoding="async"
            src={imageSource}
            onLoad={() => displayed.current++}
          />
        ) : (
          <div className="debug-placeholder">
            <Monitor size={24} aria-hidden="true" />
            <p>
              {statusError
                ? "Waiting for the session engine…"
                : current.active
                ? (!current.selection && current.state) || "Waiting for a game frame…"
                : "No active session."}
            </p>
            {!current.active && !statusError && (
              <Button variant="outline" onClick={openDashboard}>Open dashboard</Button>
            )}
          </div>
        )}
        {image && current.active && !live && !statusError && !current.selection && current.state && (
          <p className="debug-interruption" role="status">
            {current.paused ? "Session paused" : current.frame_stale ? "Waiting for a fresh Android frame" : current.state}
          </p>
        )}
        {(timings || (live && current.delivery)) && (
          <footer className="tools debug-metrics">
            <span>{current.state}</span>
            {rates && (
              <>
                <span>{rates.preview} FPS preview</span>
                {rates.capture != null && <span>{rates.capture} FPS capture</span>}
                {rates.processing != null && <span>{rates.processing} FPS decisions</span>}
              </>
            )}
            {timings && <Button variant="ghost-muted" size="sm" aria-expanded={showTimings}
              aria-controls={showTimings ? "debug-timings" : undefined} onClick={() => setShowTimings(value => !value)}>
              Frame details
            </Button>}
            {timings && showTimings && (
              <div id="debug-timings" className="tools debug-timings">
                {current.delivery && <span>{current.delivery}</span>}
                {timings.capture === "video" && <span>H.264</span>}
                {timings.capture === "snapshot" && <span>PNG</span>}
                {timings.capture_size && <span>{timings.capture_size.join(" × ")}</span>}
                <span>
                  {timings.provider?.replace("ExecutionProvider", "") ||
                    "Inference"}
                </span>
                {timings.vision_ms != null && <span>{timings.vision_ms} ms vision</span>}
                {timings.arrival_age_ms != null && <span>{timings.arrival_age_ms} ms before processing</span>}
                {timings.decision_ms != null && <span>{timings.decision_ms} ms decision</span>}
                {timings.ocr_ms != null && <span>{timings.ocr_ms} ms last menu read</span>}
                {current.frame_age_ms != null
                  ? <span>{current.frame_age_ms} ms frame age</span>
                  : current.ms != null && <span>{current.ms} ms processing latency</span>}
              </div>
            )}
            {!timings && current.delivery && <span>{current.delivery}</span>}
          </footer>
        )}
      </figure>
    </section>
  );
}
