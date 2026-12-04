import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Dropdown } from "./dropdown";
import { PanelState } from "./panel-state";
import { errorMessage } from "./error-message";
import { recordedTime } from "./history-time";
import { matchResult } from "./history-result";

const height = 210;
const left = 34;
const top = 26;
const bottom = height - top;
const dateLabel = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});

function chartGeometry(points, overview) {
  const width = overview ? 640 : Math.max(640, (points.length - 1) * 64);
  const right = width - 40;
  let min = points[0][2];
  let max = min;
  for (const [, , value] of points) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const step = (right - left) / (points.length - 1);
  const position = (index) => ({
    x: left + index * step,
    y: min === max ? (top + bottom) / 2 : bottom - (bottom - top) * (points[index][2] - min) / (max - min),
  });
  const last = points.length - 1;
  const coordinates = [];
  function append(index) {
    const { x, y } = position(index);
    coordinates.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  append(0);
  const bucketSize = overview ? Math.max(1, Math.ceil(1 / step)) : 1;
  for (let first = 1; first < last; first += bucketSize) {
    const end = Math.min(last, first + bucketSize);
    let low = first, high = first;
    for (let i = first + 1; i < end; i++) {
      if (points[i][2] < points[low][2]) low = i;
      if (points[i][2] > points[high][2]) high = i;
    }
    append(Math.min(low, high));
    if (low !== high) append(Math.max(low, high));
  }
  append(last);
  const markers = (overview ? [0, last] : points.map((_, index) => index)).map(index => {
    const { x, y } = position(index);
    const { outcome } = matchResult(points[index][5]);
    return <circle key={index} className="chart-point" data-result={outcome}
      cx={x} cy={y} r={index === last ? 5 : 3} />;
  });
  return { width, right, min, max, step, position, line: coordinates.join(" "), latest: position(last), markers };
}

function TrophyChart({ points, allBrawlers, overview }) {
  const [active, setActive] = useState(null);
  const scroll = useRef(null);
  const svg = useRef(null);
  const gradient = useId();
  const { width, right, min, max, step, position, line, latest, markers } = useMemo(
    () => chartGeometry(points, overview), [points, overview],
  );
  const selected = active === null || active >= points.length ? null : position(active);

  useLayoutEffect(() => {
    scroll.current.scrollLeft = overview ? 0 : scroll.current.scrollWidth;
  }, [points, overview]);

  function inspect(event) {
    const transform = event.currentTarget.getScreenCTM();
    if (!transform) return;
    const { x } = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
    setActive(Math.max(0, Math.min(points.length - 1, Math.round((x - left) / step))));
  }

  function move(event) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const last = points.length - 1;
    const current = active ?? last;
    const index = event.key === "Home" ? 0
      : event.key === "End" ? last
      : event.key === "ArrowLeft" ? Math.max(0, current - 1)
      : Math.min(last, current + 1);
    setActive(index);
    const offset = position(index).x / width * svg.current.clientWidth;
    const viewport = scroll.current;
    if (offset < viewport.scrollLeft || offset > viewport.scrollLeft + viewport.clientWidth) {
      viewport.scrollLeft = offset - viewport.clientWidth / 2;
    }
  }

  return (
    <div
      className="trophy-chart"
      role="group"
      tabIndex={0}
      aria-label="Trophy chart. Use the arrow keys to inspect matches."
      onPointerLeave={() => setActive(null)}
      onKeyDown={move}
      onBlur={() => setActive(null)}
    >
      <div className="trophy-chart-scroll" data-overview={overview} ref={scroll}>
        <svg ref={svg} width={width} height={height} viewBox={`0 0 ${width} ${height}`}
          aria-hidden="true" onPointerMove={inspect}>
          <defs>
            <linearGradient id={gradient} x2="0%" y2="100%">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.25" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.015" />
            </linearGradient>
          </defs>
          <g className="chart-axis">
            <line x1={left} x2={left} y1={top} y2={bottom} />
            <line x1={left} x2={right} y1={bottom} y2={bottom} />
            {min !== max && <>
              <text x={left} y={18}>{max.toLocaleString("en")}</text>
              <text x={left} y={height - 7}>{min.toLocaleString("en")}</text>
            </>}
            <text x={latest.x} y={Math.max(18, latest.y - 14)} textAnchor="middle">
              {points.at(-1)[2].toLocaleString("en")}
            </text>
          </g>
          <polygon points={`${left},${bottom} ${line} ${right},${bottom}`} fill={`url(#${gradient})`} />
          <polyline className="chart-series" points={line} fill="none" stroke="currentColor"
            strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
          {markers}
          {selected && (
            <g className="chart-crosshair">
              <line x1={selected.x} x2={selected.x} y1={top} y2={bottom} />
              <circle cx={selected.x} cy={selected.y} r="5" />
            </g>
          )}
        </svg>
      </div>
      <div className="chart-dates">
        <time dateTime={points[0][0]}>{dateLabel.format(Date.parse(points[0][0]))}</time>
        <time dateTime={points.at(-1)[0]}>{dateLabel.format(Date.parse(points.at(-1)[0]))}</time>
      </div>
      {selected && (
        <output className="chart-tooltip">
          <time dateTime={points[active][0]}>{dateLabel.format(Date.parse(points[active][0]))}</time>
          <strong>
            {points[active][2].toLocaleString("en")} {allBrawlers ? "tracked trophies" : "trophies"}
          </strong>
          <span>{matchResult(points[active][5]).label}</span>
          <span>{points[active][4] > 0 ? "+" : ""}{points[active][4]} trophies in this match</span>
        </output>
      )}
    </div>
  );
}

export function TrophyHistory({ request, initialAccount, close }) {
  const [account, setAccount] = useState(initialAccount);
  const [name, setName] = useState(null);
  const [data, setData] = useState(null);
  const [series, setSeries] = useState([]);
  const [overview, setOverview] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [pages, setPages] = useState([]);
  const [snapshot, setSnapshot] = useState(null);
  const through = pages.at(-1) ?? null;
  const hasNewerPage = pages.length > 1;
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    request("trophyHistory", { brawler: name, account, through, snapshot })
      .then((result) => {
        if (current) {
          setData(result);
          if (result.chart) setSeries(result.chart);
        }
      })
      .catch((reason) => {
        if (current) setError(errorMessage(reason));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [name, account, through, snapshot, request, attempt]);
  const latest = series.at(-1)?.[2];
  const chartPoints = overview ? series : data?.points ?? [];
  const allBrawlers = data?.selected === "";
  const accounts = data ? [...new Set([...data.accounts, data.account])] : [];
  return (
    <Dialog title="Trophy history" className="trophy-dialog" onClose={close}>
      {(accounts.length > 1 || !!data?.brawlers.length) && (
        <div className="tools trophy-toolbar">
          {accounts.length > 1 && (
            <Dropdown
              label="Player account"
              value={data.account || "unassigned"}
              options={accounts.map((tag) => [tag || "unassigned", tag ? "#" + tag : "Unassigned"])}
              onChange={(tag) => {
                if (tag === (data.account || "unassigned")) return;
                setLoading(true);
                setAccount(tag === "unassigned" ? "" : tag);
                setName(allBrawlers ? "" : null);
                setSnapshot(null);
                setPages([]);
              }}
            />
          )}
          {!!data.brawlers.length && <Dropdown
            label="Brawler trophy history"
            value={data.selected}
            options={[["", "All brawlers"], ...data.brawlers]}
            onChange={(next) => {
              if (next === data.selected) return;
              setLoading(true);
              setAccount(data.account);
              setName(next);
              setSnapshot(null);
              setPages([]);
            }}
          />}
          {!loading && !error && !hasNewerPage && latest != null && (
            <strong>
              {latest.toLocaleString("en")} {allBrawlers ? "tracked trophies" : "latest trophies"}
            </strong>
          )}
        </div>
      )}
      {allBrawlers && !loading && !error && latest != null && (
        <p className="hint">Totals include each brawler from its first match with a recorded trophy result.</p>
      )}
      {(hasNewerPage || data?.older) && (
        <nav className="tools" aria-label="Trophy history pages">
          <Button variant="outline" disabled={loading || !!error || !data?.older} onClick={() => {
            setAccount(data.account);
            setName(data.selected);
            setSnapshot(data.snapshot);
            setPages([...(pages.length ? pages : [data.newest]), data.older]);
          }}>Older matches</Button>
          <Button variant="outline" disabled={loading || !hasNewerPage} onClick={() => setPages(pages.slice(0, -1))}>
            Newer matches
          </Button>
        </nav>
      )}
      {!loading && !error && series.length >= 2 && (
        <div className="switcher" role="group" aria-label="Chart range">
          {[[hasNewerPage ? "This page" : "Recent", false], ["All", true]].map(([label, full]) => (
            <Button key={label} size="sm" variant={overview === full ? "secondary" : "ghost-muted"}
              aria-pressed={overview === full} onClick={() => setOverview(full)}>
              {label}
            </Button>
          ))}
        </div>
      )}
      <div className="trophy-plot" aria-busy={loading}>
        {loading ? (
          <PanelState loading>Loading trophy history…</PanelState>
        ) : error ? (
          <PanelState
            error
            action={
              <Button
                variant="outline"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Retry
              </Button>
            }
          >
            {error}
          </PanelState>
        ) : chartPoints.length >= 2 ? (
          <TrophyChart key={`${data.account}:${data.selected}:${overview}`}
            points={chartPoints} allBrawlers={allBrawlers} overview={overview} />
        ) : (
          <PanelState>{chartPoints.length === 1 ? "One match with a trophy result." : "No trophy results recorded."}</PanelState>
        )}
      </div>
      {!loading && !error && !!data?.points.length && (
        <div className="trophy-readings">
          <table>
            <thead>
              <tr>
                <th>Match ended</th>
                <th>{allBrawlers ? "Tracked trophies" : "Trophies"}</th>
                <th>Match change</th>
                {allBrawlers && <th>Brawlers tracked</th>}
              </tr>
            </thead>
            <tbody>
              {data.points.toReversed().map(([recorded, , trophies, count, delta], index) => (
                <tr key={index}>
                  <td>{recordedTime(recorded)}</td>
                  <td>{trophies}</td>
                  <td>{delta > 0 ? "+" : ""}{delta}</td>
                  {allBrawlers && <td>{count}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Dialog>
  );
}
