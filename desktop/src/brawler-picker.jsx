import React, { useMemo, useRef, useState } from "react";
import { brawlers, brawlersByKey } from "./brawler-catalog";
import { Button } from "../ui/Button";
import { SearchField } from "../ui/SearchField";
import { PanelState } from "./panel-state";
import { Dropdown } from "./dropdown";
import { Checkbox } from "../ui/Checkbox";
import { NumberSetting } from "./number-setting";
import { hasQueueTarget, rosterKey } from "../roster.cjs";
import { useScrollEdges } from "./scroll-edges";
import { ArrowDownWideNarrow, ArrowUpNarrowWide, UserRound } from "lucide-react";

const Catalog = React.memo(function Catalog({ shown, selected, choose, stats, positions }) {
  const [focusedKey, setFocusedKey] = useState(null);
  const tabStop = shown.find(item => item.key === focusedKey)?.key
    ?? shown.find(item => item.key === selected)?.key ?? shown[0]?.key;
  function navigate(event) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const buttons = event.currentTarget.children;
    const index = Array.prototype.indexOf.call(buttons, event.target);
    if (index < 0) return;
    let next;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = buttons.length - 1; break;
      case "ArrowLeft": next = index - 1; break;
      case "ArrowRight": next = index + 1; break;
      case "ArrowUp":
      case "ArrowDown": {
        const columns = getComputedStyle(event.currentTarget).gridTemplateColumns.split(" ").length;
        next = index + (event.key === "ArrowUp" ? -columns : columns);
        break;
      }
      default: return;
    }
    event.preventDefault();
    buttons[Math.max(0, Math.min(next, buttons.length - 1))].focus();
  }
  return (
    <div className="brawler-catalog" role="toolbar" aria-label="Choose a brawler" onKeyDown={navigate}>
      {shown.map((item) => {
        const record = stats.get(item.key);
        const order = positions.get(item.key);
        return (
          <button
            key={item.key}
            aria-label={"Select " + item.name}
            aria-description={order ? "Queue position " + order : undefined}
            aria-pressed={selected === item.key}
            tabIndex={item.key === tabStop ? 0 : -1}
            onFocus={() => setFocusedKey(item.key)}
            onClick={() => choose(item)}
          >
            {item.icon ? (
              <img src={"brawlers/" + item.icon} alt="" loading="lazy" />
            ) : (
              <UserRound aria-hidden="true" />
            )}
            {order && <span className="catalog-order" title={"Queue position " + order}>{order}</span>}
            <span>{item.name}</span>
            {record && <small>{record.trophies} trophies</small>}
          </button>
        );
      })}
    </div>
  );
});

export function BrawlerPicker({ add, rows, editing, readOnly, setEditing, stats, children }) {
  const [search, setSearch] = useState("");
  const searchField = useRef(null);
  const [descending, setDescending] = useState(false);
  const [sortPreference, setSort] = useState("name");
  const sort = stats.size ? sortPreference : "name";
  const [owned, setOwned] = useState(false);
  const [selectedKey, setSelectedKey] = useState(() => rosterKey(rows[0]?.brawler || brawlers[0].name));
  const editingKey = editing && rosterKey(editing.brawler ?? "");
  const positions = useMemo(() => {
    const result = new Map();
    rows.forEach(({ brawler }, index) => {
      const key = rosterKey(brawler ?? "");
      if (key && !result.has(key)) result.set(key, index + 1);
    });
    return result;
  }, [rows]);
  const available = useMemo(
    () =>
      brawlers.concat(
        Array.from(stats, ([key, item]) => ({ ...item, key })).filter(
          (item) => !brawlersByKey.has(item.key),
        ),
      ),
    [stats],
  );
  const query = search.trim().toLowerCase();
  const key = rosterKey(query);
  const shown = useMemo(
    () =>
      available
        .filter(
          (item) =>
            (key ? item.key.includes(key) : item.name.toLowerCase().includes(query)) &&
            (!owned || !stats.size || stats.has(item.key)),
        )
        .sort((a, b) => {
          if (sort === "name") return (descending ? -1 : 1) * a.name.localeCompare(b.name);
          const first = stats.get(a.key)?.[sort];
          const second = stats.get(b.key)?.[sort];
          if ((first == null) !== (second == null))
            return first == null ? 1 : -1;
          return (
            (descending ? -1 : 1) *
            (((first ?? 0) - (second ?? 0)) ||
              a.name.localeCompare(b.name))
          );
        }),
    [available, key, query, descending, stats, sort, owned],
  );
  const [viewport, edges] = useScrollEdges(shown.length);
  React.useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [query, owned, sort, descending, viewport]);
  React.useLayoutEffect(() => {
    if (!editingKey) return;
    setSelectedKey(editingKey);
    const list = viewport.current;
    const item = list?.querySelector('[aria-pressed="true"]');
    if (!item) return;
    const bounds = list.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < bounds.top || row.bottom > bounds.bottom)
      list.scrollTop += row.top - bounds.top - (bounds.height - row.height) / 2;
  }, [editingKey, viewport]);
  const selected = shown.find(item => item.key === selectedKey) ?? shown[0];
  const [selection, selectionEdges] = useScrollEdges(editing ? null : selected?.key);
  const choose = React.useCallback((item) => {
    setEditing(null);
    setSelectedKey(item.key);
  }, [setEditing]);
  return (
    <div className="brawler-layout">
      <section className="catalog-panel">
        <div className="catalog-toolbar">
          <SearchField
            className="catalog-search"
            inputRef={searchField}
            label="Search brawlers"
            value={search}
            onChange={setSearch}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing || !shown.length) return;
              event.preventDefault();
              choose(shown[0]);
              requestAnimationFrame(() => {
                if (document.activeElement !== searchField.current) return;
                const target = selection.current?.querySelector('input[type="number"]');
                target?.focus();
                target?.select();
              });
            }}
          />
          <div className="catalog-sort">
            {!!stats.size && (
              <Dropdown
                label="Sort catalog"
                value={sort}
                options={[
                  ["name", "Name"],
                  ["trophies", "Trophies"],
                  ["power", "Power level"],
                ]}
                onChange={setSort}
              />
            )}
            <Button
              size="icon-sm"
              variant="outline"
              title={descending ? "Sort ascending" : "Sort descending"}
              aria-label={descending ? "Sort ascending" : "Sort descending"}
              onClick={() => setDescending(!descending)}
            >
              {descending ? <ArrowDownWideNarrow /> : <ArrowUpNarrowWide />}
            </Button>
          </div>
          {!!stats.size && (
            <label className="tools">
              <Checkbox checked={owned} onCheckedChange={setOwned} /> Owned only
            </label>
          )}
        </div>
        <div
          hidden={!shown.length}
          className="catalog-viewport overflow-fade"
          ref={viewport}
          data-overflow-start={edges.start}
          data-overflow-end={edges.end}
          role="region"
          aria-label="Brawler catalog"
        >
          <Catalog shown={shown} selected={editingKey ?? selected?.key}
            choose={choose} stats={stats} positions={positions} />
        </div>
        {!shown.length && (
          <PanelState
            action={
              <Button
                variant="ghost-muted"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setOwned(false);
                  searchField.current?.focus();
                }}
              >
                Clear filters
              </Button>
            }
          >
            No brawlers found.
          </PanelState>
        )}
      </section>
      {editing ? children : selected && (
        <BrawlerSelection key={selected.key} selected={selected} rows={rows} add={add}
          readOnly={readOnly} record={stats.get(selected.key)} selection={selection} edges={selectionEdges} />
      )}
    </div>
  );
}

function BrawlerSelection({ selected, rows, add, record, readOnly, selection, edges }) {
  const queuedIndex = rows.findIndex(row => rosterKey(row.brawler ?? "") === selected.key);
  const queued = rows[queuedIndex];
  return (
    <section ref={selection} className="brawler-selection overflow-fade" aria-label="Selected brawler"
      data-overflow-start={edges.start} data-overflow-end={edges.end}>
      <div className="selection-title">
        {selected.icon && <img src={"brawlers/" + selected.icon} alt="" />}
        <div>
          <h2>{selected.name}</h2>
          {record && <small>{record.trophies.toLocaleString("en-US")} trophies</small>}
        </div>
      </div>
      {readOnly
        ? <ProfileLimits queued={queued} position={queuedIndex + 1} count={rows.length} />
        : <QueueTargets {...{ selected, rows, queuedIndex, queued, add }} />}
    </section>
  );
}

function ProfileLimits({ queued, position, count }) {
  return (
    <dl className="profile-limits">
      {queued ? (
        <>
          <div><dt>Profile position</dt><dd>{position} of {count}</dd></div>
          {queued.trophies > 0 && <div><dt>Trophy target</dt><dd>{queued.trophies.toLocaleString("en-US")}</dd></div>}
          {queued.matches > 0 && <div><dt>Match target</dt><dd>{queued.matches}</dd></div>}
          {queued.wins > 0 && <div><dt>Win target</dt><dd>{queued.wins}</dd></div>}
          {!hasQueueTarget(queued) && <div><dt>Target</dt><dd>No limit</dd></div>}
        </>
      ) : <div><dt>Profile</dt><dd>Not queued</dd></div>}
    </dl>
  );
}

function QueueTargets({ selected, rows, queuedIndex, queued, add }) {
  const [targets, setTargets] = useState({});
  const draft = {
    matches: queued?.matches ?? 0,
    wins: queued?.wins ?? 0,
    trophies: queued?.trophies ?? 0,
    ...targets,
  };
  const targetRequired = !hasQueueTarget(draft) && (
    (queuedIndex >= 0 && queuedIndex < rows.length - 1) ||
    rows.some((row, index) => index !== queuedIndex && !hasQueueTarget(row))
  );
  return (
    <>
      <div className="fields" role="group" aria-label="Queue targets">
        {[
          ["matches", "Matches"],
          ["wins", "Wins"],
          ["trophies", "Trophies"],
        ].map(([key, label]) => (
          <NumberSetting
            key={key}
            ariaLabel={"Target " + key}
            label={label}
            value={draft[key]}
            onChange={(value) =>
              setTargets((previous) => ({ ...previous, [key]: value }))
            }
          />
        ))}
      </div>
      {!targetRequired && <p className="hint">
        {hasQueueTarget(draft) ? "The first target reached advances the queue. Zero disables a target."
          : "No target set. Play until you stop the session."}
      </p>}
      {targetRequired && <p className="field-error" role="status">
        Set a target here. Only the last queue entry can run without one.
      </p>}
      <Button
        disabled={targetRequired}
        onClick={() => {
          add({
            ...(queued ?? selected.combat),
            ...draft,
            brawler: selected.name,
          });
          setTargets({});
        }}
      >
        {queued ? "Update queue entry" : "Add to queue"}
      </Button>
    </>
  );
}
