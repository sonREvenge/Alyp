import { useEffect, useMemo, useRef, useState } from "react";
import { Trophy } from "lucide-react";
import { stringify } from "smol-toml";
import { Button } from "../ui/Button";
import { Dropdown } from "./dropdown";
import { errorMessage as message } from "./error-message";
import { useScrollEdges } from "./scroll-edges";
import { playerTag, rosterKey, validGoal, validTag } from "../roster.cjs";


export function TrophyPush({
  request,
  parsed,
  applyQueue,
  undoQueue,
  active,
  onRoster,
}) {
  const [ready, setReady] = useState(false);
  const [tag, setTag] = useState("");
  const [goal, setGoal] = useState(0);
  const [snapshot, setSnapshot] = useState(null);
  const [hasKey, setHasKey] = useState(false);
  const [cached, setCached] = useState(false);
  const [error, setError] = useState("");
  const [operation, setOperation] = useState(null);
  const rosterRequest = useRef(0);
  const busy = operation !== null;
  const [order, setOrder] = useState("highest");
  useEffect(() => {
    let disposed = false;
    request("pushSettings")
      .then((saved) => {
        if (disposed) return;
        setTag(saved.tag);
        setGoal(saved.goal);
        setOrder(saved.order);
        setHasKey(saved.hasKey);
        if (saved.snapshot) {
          setSnapshot(saved.snapshot);
          setCached(true);
        }
      })
      .catch((error) => {
        if (!disposed) setError(message(error));
      })
      .finally(() => {
        if (!disposed) setReady(true);
      });
    return () => {
      disposed = true;
    };
  }, [request]);
  const account = playerTag(tag);
  useEffect(() => {
    if (
      !ready ||
      operation === "load" ||
      snapshot?.tag === account ||
      !validTag(account)
    )
      return;
    let current = true;
    const generation = rosterRequest.current;
    const timer = setTimeout(async () => {
      try {
        const saved = await request("cachedRoster", { tag: account });
        if (current && generation === rosterRequest.current && saved) {
          setSnapshot(saved);
          setCached(true);
        }
      } catch (error) {
        if (current && generation === rosterRequest.current)
          setError(message(error));
      }
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [account, operation, ready, request, snapshot]);
  const target = Number(goal);
  const targetLabel = target.toLocaleString("en-US");
  const preview =
    snapshot && snapshot.tag === account && validGoal(target) ? snapshot : null;
  const entries = useMemo(
    () =>
      preview
        ? preview.roster
            .filter(({ trophies }) => trophies < target)
            .sort(
              (a, b) =>
                (order === "name"
                  ? 0
                  : order === "highest"
                    ? b.trophies - a.trophies
                    : a.trophies - b.trophies) || a.name.localeCompare(b.name),
            )
        : [],
    [preview, target, order],
  );
  const [rosterViewport, rosterEdges] = useScrollEdges(
    preview ? entries.length : null,
  );
  const applied = useMemo(() => {
    const queue = parsed.doc?.queue;
    if (!preview || queue?.length !== entries.length) return false;
    if (playerTag(parsed.doc.player_tag) !== preview.tag) return false;
    return entries.every(({ name }, index) => {
      const row = queue[index];
      return (
        rosterKey(row.brawler ?? "") === rosterKey(name) &&
        row.trophies === target &&
        !row.matches &&
        !row.wins
      );
    });
  }, [parsed, preview, entries, target]);
  function remember(settings) {
    request("savePushSettings", settings).catch((error) =>
      setError(message(error)),
    );
  }
  async function forgetKey() {
    setOperation("forget");
    setError("");
    try {
      await request("forgetPushKey");
      setHasKey(false);
    } catch (error) {
      setError(message(error));
    } finally {
      setOperation(null);
    }
  }
  async function load(event) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    if (!validTag(account)) {
      setError("Enter the player tag from your Brawl Stars profile.");
      form.elements.tag.focus();
      return;
    }
    if (!validGoal(target)) {
      setError("Enter a whole number greater than zero for the trophy goal.");
      form.elements.goal.focus();
      return;
    }
    const requestId = ++rosterRequest.current;
    setOperation("load");
    setError("");
    const data = Object.fromEntries(new FormData(form));
    try {
      const result = await request("pushPreview", {
        ...data,
        goal: target,
      });
      if (rosterRequest.current !== requestId) return;
      setSnapshot(result);
      setTag("#" + result.tag);
      setHasKey(true);
      setCached(false);
      form.elements.token.value = "";
      onRoster(result);
    } catch (error) {
      if (rosterRequest.current !== requestId) return;
      if (snapshot) setCached(true);
      setError(message(error));
    } finally {
      if (rosterRequest.current === requestId) setOperation(null);
    }
  }
  function apply() {
    if (parsed.error || active || busy || !entries.length) return;
    const existing = new Map(
      (parsed.doc.queue ?? []).map((row) => [
        rosterKey(row.brawler || ""),
        row,
      ]),
    );
    const queue = entries.map(({ name }) => {
      const row = {
        ...existing.get(rosterKey(name)),
        brawler: name,
        trophies: target,
      };
      delete row.matches;
      delete row.wins;
      return row;
    });
    applyQueue(stringify({ ...parsed.doc, player_tag: preview.tag, queue }));
    onRoster(preview);
  }
  const undoButton = undoQueue && (
    <Button variant="outline" onClick={undoQueue} disabled={active || busy}>
      Undo replacement
    </Button>
  );
  return (
    <section className="page push-page">
      <h1>Push all to</h1>
      <p className="hint">
        Queue owned brawlers until each reaches the target.
      </p>
      <div className="push-layout">
        <form className="box settings-card" onSubmit={load}>
          <h2>
            <Trophy size={18} /> Account and target
          </h2>
          <div className="form-stack">
            <label>
              Player tag
              <input
                name="tag"
                autoComplete="off"
                placeholder="#PLAYER"
                value={tag}
                required
                disabled={!ready || operation === "forget"}
                onChange={(event) => {
                  const next = event.target.value;
                  ++rosterRequest.current;
                  setOperation(null);
                  setError("");
                  setTag(next);
                  remember({ tag: next.trim() });
                }}
              />
            </label>
            <label>
              Brawl Stars API key
              <input
                name="token"
                type="password"
                autoComplete="off"
                placeholder={hasKey ? "Use saved key" : undefined}
                required={!hasKey}
                disabled={!ready || busy}
              />
            </label>
            <label>
              Trophy target per brawler
              <input
                name="goal"
                type="number"
                min={0}
                step={1}
                value={goal}
                onChange={(event) => {
                  const next = event.target.value;
                  setGoal(next);
                  remember({ goal: Number(next) });
                }}
                required
                disabled={!ready || busy}
              />
            </label>
          </div>
          <div className="tools">
            <Button type="submit" disabled={!ready || busy}>
              {operation === "load"
                ? "Loading roster…"
                : preview
                  ? "Refresh roster"
                  : "Preview queue"}
            </Button>
            {hasKey && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={forgetKey}
              >
                {operation === "forget"
                  ? "Forgetting key…"
                  : "Forget saved key"}
              </Button>
            )}
            {!entries.length && undoButton}
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </form>
        {preview && (
          <section className="box settings-card" aria-label="Queue preview">
            <h2>{preview.name || "Player roster"}</h2>
            {cached && (
              <p className="hint">
                Last saved roster
                {preview.fetchedAt && (
                  <>
                    {" "}
                    <time dateTime={preview.fetchedAt}>
                      {new Date(preview.fetchedAt).toLocaleString()}
                    </time>
                  </>
                )}
              </p>
            )}
            <p>
              {entries.length
                ? `${entries.length} of ${preview.roster.length} owned brawlers below ${targetLabel} trophies.`
                : `Every owned brawler has reached ${targetLabel} trophies.`}
            </p>
            {!!entries.length && (
              <div className="push-order">
                <label htmlFor="trophy-run-order">Run order</label>
                <Dropdown
                  id="trophy-run-order"
                  label="Trophy run order"
                  value={order}
                  options={[
                    ["highest", "Highest trophies first"],
                    ["lowest", "Lowest trophies first"],
                    ["name", "By name"],
                  ]}
                  onChange={(next) => {
                    setOrder(next);
                    remember({ order: next });
                  }}
                />
              </div>
            )}
            {!!entries.length && (
              <div
                className="push-roster-viewport overflow-fade"
                ref={rosterViewport}
                data-overflow-start={rosterEdges.start}
                data-overflow-end={rosterEdges.end}
              >
                <ol className="push-roster">
                  {entries.map(({ name, trophies }) => (
                    <li key={name}>
                      <span>{name}</span>
                      <span>
                        {trophies.toLocaleString("en-US")} → {targetLabel}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
            {!!entries.length && (
              <>
                <p className="hint" role="status">
                  {applied
                    ? "Queue is up to date."
                    : active
                      ? "Stop the current session to replace the queue."
                      : "Start from Dashboard with this account open in the game."}
                </p>
                {parsed.error && (
                  <p role="alert">Fix the profile in Brawlers first.</p>
                )}
                {(!applied || undoButton) && (
                  <div className="tools">
                    {!applied && (
                      <Button
                        onClick={apply}
                        disabled={active || busy || !!parsed.error}
                      >
                        Replace current queue
                      </Button>
                    )}
                    {undoButton}
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </div>
    </section>
  );
}
