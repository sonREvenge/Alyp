import React from "react";
import { Button } from "../ui/Button";
import { Dropdown } from "./dropdown";
import { compare, t } from "./i18n";

async function digest(code) {
  const data = new TextEncoder().encode(code);
  const bytes = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function Community({ api, doc, disabled, install, task }) {
  const [styles, setStyles] = React.useState(null);
  const [mode, setMode] = React.useState("");
  const [originals, setOriginals] = React.useState(new Map());
  React.useEffect(() => {
    let cancelled = false;
    const library = doc.pyla_styles ?? {};
    const entries = Object.keys(doc.pyla_sources ?? {});
    Promise.all(entries.map(async name => [name, await digest(library[name])])).then(result => {
      if (!cancelled) setOriginals(new Map(result));
    });
    return () => { cancelled = true; };
  }, [doc.pyla_styles, doc.pyla_sources]);
  const [sort, setSort] = React.useState("name");
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  React.useEffect(() => {
    let cancelled = false;
    setStyles(null);
    async function load() {
      const entries = await api("communityPlaystyles");
      return Promise.all(entries.map(async entry => ({
        name: entry.name,
        code: entry.code,
        hash: await digest(entry.code),
        description: typeof entry.description === "string" ? entry.description : "",
        author: typeof entry.author === "string" ? entry.author : "",
        modes: Array.isArray(entry.gamemodes) ? entry.gamemodes.filter(m => typeof m === "string") : [],
      })));
    }
    load().then(items => {
      if (!cancelled) setStyles(items);
    }).catch(() => {
      if (!cancelled) setStyles([]);
    });
    return () => { cancelled = true; };
  }, [api, revision]);

  if (!styles) return <p role="status">{t("Loading files…")}</p>;
  if (!styles.length) return <div className="tools" role="status">
    {t("Unavailable")} <Button variant="outline" onClick={refresh}>{t("Retry")}</Button>
  </div>;

  const labels = new Map([
    ["solo showdown", t("Solo Showdown")], ["duo showdown", t("Duo Showdown")],
    ["trio showdown", t("Trio Showdown")], ["all", t("All game modes")],
  ]);
  const label = key => labels.get(key) ?? key;
  const modes = [...new Set(styles.flatMap(item => item.modes))].filter(key => key && key !== "all");
  const visible = styles.filter(item => !mode || item.modes.includes(mode) || item.modes.includes("all"));
  visible.sort((a, b) => compare(a[sort], b[sort]) || compare(a.name, b.name));

  return <section className="community">
    <div className="tools spread">
      <strong>PylaAI / playstyles</strong>
      <div className="tools">
        <Dropdown label={t("Game mode")} options={[["", t("All game modes")], ...modes.map(key => [key, label(key)])]}
          value={mode} onChange={setMode} />
        <Dropdown label={t("Sort catalog")} options={[["name", t("Name")], ["author", t("Author")]]}
          value={sort} onChange={setSort} />
      </div>
    </div>
    <div className="style-library">
      {visible.map(item => {
        const { name, code, hash } = item;
        const local = doc.pyla_styles?.[name];
        const installed = local === code;
        const update = local !== undefined && originals.has(name) && originals.get(name) === doc.pyla_sources?.[name] && !installed;
        return <article className="style-row" key={hash + name}>
          <div className="style-description">
            <h2>{name}</h2>
            <p>{[item.author, ...item.modes.map(label)].filter(Boolean).join(" · ")}</p>
            {item.description && <p>{item.description}</p>}
          </div>
          <Button variant="outline" size="sm" disabled={disabled || installed || (local !== undefined && !update)}
            onClick={() => task(async () => {
              if (update && await digest(local) !== doc.pyla_sources[name]) {
                throw new Error(t("A playstyle with this name already exists."));
              }
              await api("validatePlaystyle", { code });
              install(item, update);
            })}>
            {installed ? t("Installed") : update ? t("Update") : local !== undefined ? t("Local copy") : t("Install")}
          </Button>
        </article>;
      })}
    </div>
  </section>;
}
