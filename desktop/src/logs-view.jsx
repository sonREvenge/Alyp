import React, { useEffect, useLayoutEffect, useState } from "react";
import { ArrowDownToLine, Search } from "lucide-react";
import { Button } from "../ui/Button";
import { Dropdown } from "./dropdown";
import { PanelState } from "./panel-state";
import { errorMessage } from "./error-message";

const sessionDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const eventTime = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function Logs({
  request,
  active,
  minimized,
  busy,
  exportLogs,
  logError,
  dropped,
  recording,
  openRecordings,
}) {
  const [search, setSearch] = useState("");
  const [level, setLevel] = useState("all");
  const [refresh, setRefresh] = useState(0);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [follow, setFollow] = useState(true);
  const [pages, setPages] = useState([]);
  const [older, setOlder] = useState(null);
  const before = pages.at(-1) ?? null;
  const live = active && follow && before === null;
  const loaded = React.useRef(null);
  const lastSearch = React.useRef("");
  const searchField = React.useRef(null);
  const consoleRef = React.useRef(null);
  const pageEdge = React.useRef(null);
  const hasFilters = Boolean(search || level !== "all");
  useEffect(() => {
    if (minimized) return;
    let current = true;
    let timer;
    const query = JSON.stringify([search, level, before]);
    const cached = loaded.current?.query === query;
    const refreshing = cached && loaded.current.refresh !== refresh;
    if (cached && !follow && !refreshing) {
      setLoading(false);
      return;
    }
    let revision = cached ? loaded.current.revision : null;
    if (!cached) {
      loaded.current = null;
      setRows([]);
      setOlder(null);
    }
    if (!cached || refreshing) setLoading(true);
    setError("");
    async function poll() {
      try {
        const result = await request("events", {
          search,
          level,
          before,
          revision,
          include_id: true,
        });
        if (current) {
          revision = result.revision;
          loaded.current = { query, revision, refresh };
          if (result.rows) {
            setRows(result.rows);
            setOlder(result.older ?? null);
          }
          setError("");
        }
      } catch (e) {
        if (current) setError(errorMessage(e));
      } finally {
        if (current) {
          setLoading(false);
          if (live) timer = setTimeout(poll, 2000);
        }
      }
    }
    const typing = search && lastSearch.current !== search;
    lastSearch.current = search;
    timer = setTimeout(poll, typing ? 200 : 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [request, search, level, before, refresh, follow, live, minimized]);

  useLayoutEffect(() => {
    if (loading) return;
    const viewport = consoleRef.current;
    if (viewport && pageEdge.current) {
      viewport.scrollTop = pageEdge.current === "bottom" ? viewport.scrollHeight : 0;
    }
    pageEdge.current = null;
  }, [rows, loading]);

  useLayoutEffect(() => {
    const viewport = consoleRef.current;
    if (follow && viewport && !loading) viewport.scrollTop = viewport.scrollHeight;
  }, [follow, rows, loading]);

  function changePage(next, edge) {
    pageEdge.current = edge;
    setFollow(false);
    setPages(next);
    consoleRef.current?.focus({ preventScroll: true });
  }

  const emptyLog = !active && !hasFilters && !pages.length && !rows.length && !loading && !error;
  return (
    <section className="page logs-page">
      <div className="tools spread">
        <h1>Logs</h1>
        <div className="tools">
          <Button variant="outline" disabled={busy} onClick={openRecordings}>
            Recordings folder
          </Button>
          {!emptyLog && <Button variant="outline" disabled={busy} onClick={exportLogs}>
            Export logs
          </Button>}
          <Button
            variant="outline"
            disabled={loading}
            onClick={() => setRefresh((value) => value + 1)}
          >
            Refresh
          </Button>
        </div>
      </div>
      <div className="console-filters">
        <label className="console-search">
          <span className="sr-only">Search events</span>
          <Search size={15} aria-hidden="true" />
          <input
            ref={searchField}
            type="search"
            value={search}
            placeholder="Search events"
            maxLength={200}
            onChange={(e) => {
              setPages([]);
              setSearch(e.target.value);
            }}
          />
        </label>
        <label htmlFor="log-level">
          <span className="sr-only">Level</span>
          <Dropdown
            id="log-level"
            label="Level"
            value={level}
            onChange={(value) => {
              setPages([]);
              setLevel(value);
            }}
            options={[
              ["all", "All levels"],
              ["info", "Info"],
              ["error", "Errors"],
            ]}
          />
        </label>
      </div>
      {error && rows.length > 0 && <p role="alert">{error}</p>}
      {recording && (
        <div className="box" role="status">
          {recording.saved
            ? "Diagnostic recording saved"
            : recording.error
              ? "Recording failed. " + recording.error
              : recording.active
                ? "Recording diagnostic trace"
                : "Diagnostic recording stopped"}
          {recording.saved && recording.error && (
            <p role="alert">{recording.error}</p>
          )}
          <p>{(recording.bytes / 1024 / 1024).toFixed(1)} MB</p>
          {recording.limit_reached && <p>{recording.limit_kind === "entries"
            ? "Archive entry limit reached" : "Recording size limit reached"}</p>}
          {recording.saved && recording.frames_written === 0 && (
            <p>No frames were saved for replay.</p>
          )}
          {recording.dropped > 0 && <p>{recording.dropped} events skipped</p>}
          {recording.skipped_frames > 0 && (
            <p>{recording.skipped_frames} sampled frames skipped</p>
          )}
        </div>
      )}
      {logError && (
        <p role="alert">Some session events could not be saved. {logError}</p>
      )}
      {dropped > 0 && (
        <p role="status">
          {dropped} {dropped === 1 ? "session event was" : "session events were"} not saved.
        </p>
      )}
      <div className="log-console">
        <div className="console-bar tools spread">
          <h2>{live ? "Live events" : active ? "Paused view" : "Saved events"}</h2>
          <div className="tools">
            {older !== null && (
              <Button
                variant="ghost-muted"
                size="sm"
                disabled={loading}
                onClick={() => changePage(
                  pages.length ? [...pages, older] : [rows[0][6] + 1, older],
                  "bottom",
                )}
              >
                Older
              </Button>
            )}
            {pages.length > 1 && (
              <Button
                variant="ghost-muted"
                size="sm"
                disabled={loading}
                onClick={() => changePage(pages.slice(0, -1), "top")}
              >
                Newer
              </Button>
            )}
            {!emptyLog && <Button
              variant="ghost-muted"
              size="sm"
              aria-pressed={follow}
              onClick={() => {
                setPages([]);
                setFollow((value) => !value);
              }}
            >
              <ArrowDownToLine aria-hidden="true" /> Follow latest
            </Button>}
          </div>
        </div>
        <div
          ref={consoleRef}
          className="console-viewport"
          role="region"
          aria-label="Session output"
          aria-busy={loading}
          tabIndex={0}
          onScroll={(event) => {
            const viewport = event.currentTarget;
            if (
              viewport.scrollHeight -
                viewport.scrollTop -
                viewport.clientHeight >
              24
            )
              setFollow(false);
          }}
        >
          {loading && !rows.length ? (
            <PanelState loading>Loading events…</PanelState>
          ) : error && !rows.length ? (
            <PanelState error>{error}</PanelState>
          ) : !rows.length ? (
            <PanelState
              action={
                hasFilters && (
                  <Button
                    variant="ghost-muted"
                    size="sm"
                    onClick={() => {
                      setSearch("");
                      setLevel("all");
                      setPages([]);
                      searchField.current?.focus();
                    }}
                  >
                    Clear filters
                  </Button>
                )
              }
            >
              {hasFilters
                ? "No events for these filters."
                : "No session events recorded."}
            </PanelState>
          ) : (
            <ConsoleSessions rows={rows} />
          )}
        </div>
      </div>
    </section>
  );
}

const ConsoleSessions = React.memo(function ConsoleSessions({ rows }) {
  const sessions = [];
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    const [time, serial, mode, , , run] = row;
    const stamp = Date.parse(time);
    const date = new Date(stamp);
    const day =
      date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
    const key = JSON.stringify([run, serial, mode, day]);
    if (sessions.at(-1)?.key !== key)
      sessions.push({
        key,
        serial,
        time,
        label: Number.isFinite(stamp)
          ? sessionDate.format(stamp)
          : "Unknown date",
        rows: [],
      });
    sessions.at(-1).rows.push({ row, stamp });
  }

  return (
    <div className="console-sessions">
      {sessions.map((session, i) => (
        <section key={session.key + i} className="console-session">
          <header>
            <span>{session.serial || "Unknown device"}</span>
            <time dateTime={session.time} title="First event shown">
              {session.label}
            </time>
          </header>
          <ol className="console-lines">
            {session.rows.map(
              ({ row: [time, , , severity, message, , id], stamp }, index) => (
                <ConsoleLine
                  key={id ?? time + ":" + index}
                  {...{ time, severity, message, stamp }}
                />
              ),
            )}
          </ol>
        </section>
      ))}
    </div>
  );
});

const ConsoleLine = React.memo(function ConsoleLine({
  time,
  severity,
  message,
  stamp,
}) {
  return (
    <li data-level={severity}>
      <time dateTime={time} title={Number.isFinite(stamp) ? sessionDate.format(stamp) : undefined}>
        {Number.isFinite(stamp) ? eventTime.format(stamp) : "Unknown"}
      </time>
      <span className="console-message">
        {severity === "error" && (
          <span className="sr-only" role="img" aria-label="Error" />
        )}
        {message}
      </span>
    </li>
  );
});
