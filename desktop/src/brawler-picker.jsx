import React, { useMemo, useRef, useState } from "react";
import { brawlers, brawlersByKey } from "./brawler-catalog";
import { Button } from "../ui/Button";
import { PanelState } from "./panel-state";
import { Dropdown } from "./dropdown";
import { Checkbox } from "../ui/Checkbox";
import { NumberSetting } from "./number-setting";
import { hasQueueTarget, rosterKey } from "../roster.cjs";
import { useScrollEdges } from "./scroll-edges";
import { UserRound } from "lucide-react";

const Catalog = React.memo(function Catalog({ shown, selected, choose, stats }) {
  const [focusedKey, setFocusedKey] = useState(null);
  const tabStop = shown.find(item => item.key === focusedKey)?.key ?? selected ?? shown[0]?.key;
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
        return (
          <button
            key={item.key}
            aria-label={"Select " + item.name}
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
            <span>{item.name}</span>
            {record && <small>{record.trophies} trophies</small>}
          </button>
        );
      })}
    </div>
  );
});

export function BrawlerPicker({ add, rows = [], editing, setEditing, stats }) {
  const [search, setSearch] = useState("");
  const searchField = useRef(null);
  const [descending, setDescending] = useState(false);
  const [sortPreference, setSort] = useState("name");
  const sort = stats.size ? sortPreference : "name";
  const [owned, setOwned] = useState(false);
  const [selectedKey, setSelectedKey] = useState(brawlers[0].key);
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
  const selected = shown.find(item => item.key === selectedKey) ?? shown[0];
  const choose = React.useCallback((item) => {
    setEditing(null);
    setSelectedKey(item.key);
  }, [setEditing]);
  return (
    <div className="brawler-layout">
      <section>
        <div className="catalog-toolbar tools">
          <input
            ref={searchField}
            type="search"
            aria-label="Search brawlers"
            placeholder="Search brawlers"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Button
            variant="ghost-muted"
            onClick={() => setDescending(!descending)}
            aria-label={descending ? "Sort ascending" : "Sort descending"}
          >
            {sort === "name"
              ? descending
                ? "Z–A"
                : "A–Z"
              : descending
                ? "High–low"
                : "Low–high"}
          </Button>
          {!!stats.size && (
            <>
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
              <label className="tools">
                <Checkbox checked={owned} onCheckedChange={setOwned} /> Owned
                only
              </label>
            </>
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
          <Catalog shown={shown} selected={editing ? null : selected?.key} choose={choose} stats={stats} />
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
      {!editing && selected && (
        <BrawlerSelection key={selected.key} selected={selected} rows={rows} add={add} />
      )}
    </div>
  );
}

function BrawlerSelection({ selected, rows, add }) {
  const [targets, setTargets] = useState({});
  const queuedIndex = rows.findIndex(row => rosterKey(row.brawler ?? "") === selected.key);
  const queued = rows[queuedIndex];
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
    <section className="brawler-selection" aria-label="Selected brawler">
      <div className="selection-title">
        {selected.icon && <img src={"brawlers/" + selected.icon} alt="" />}
        <h2>{selected.name}</h2>
      </div>
      <div className="fields">
        {[
          ["matches", "Target matches"],
          ["wins", "Target wins"],
          ["trophies", "Target trophies"],
        ].map(([key, label]) => (
          <NumberSetting
            key={key}
            label={label}
            value={draft[key]}
            onChange={(value) =>
              setTargets((previous) => ({ ...previous, [key]: value }))
            }
          />
        ))}
      </div>
      <p className="hint">
        The first target reached advances the queue. Zero disables a target.
      </p>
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
    </section>
  );
}
