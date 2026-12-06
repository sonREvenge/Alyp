import React from "react";
import { stringify } from "smol-toml";
import { Button } from "../ui/Button";
import { Dropdown } from "./dropdown";
import { Checkbox } from "../ui/Checkbox";
import { Disclosure } from "./disclosure";

import { NumberSetting } from "./number-setting";
import { useScrollEdges } from "./scroll-edges";
import { customActions } from "./profile";

const providers = [
  ["auto", "Automatic"],
  ["cpu", "CPU"],
  ["dml", "DirectML"],
  ["cuda", "CUDA"],
  ["coreml", "Core ML"],
  ["rocm", "ROCm"],
  ["migraphx", "MIGraphX"],
];

export function SettingsContent({ children }) {
  const [viewport, edges] = useScrollEdges();
  return (
    <div
      className="settings-content overflow-fade"
      ref={viewport}
      data-overflow-start={edges.start}
      data-overflow-end={edges.end}
    >
      {children}
    </div>
  );
}

export function SettingsPanel({
  parsed,
  setProfile,
  calibrate,
  repair,
  busy,
  save,
  saved,
  name,
  request,
}) {
  const [installed, setInstalled] = React.useState(null);
  const [deviceError, setDeviceError] = React.useState("");
  React.useEffect(() => {
    let active = true;
    request("inferenceDevices").then(
      (devices) => { if (active) setInstalled(devices); },
      () => { if (active) setDeviceError("Could not read the installed inference devices."); },
    );
    return () => { active = false; };
  }, [request]);
  const { doc, error } = parsed;
  if (error)
    return (
      <section className="box settings-card">
        <h2>Profile needs attention</h2>
        <p role="alert">{error}</p>
        <Button variant="outline" onClick={repair}>
          Edit TOML source
        </Button>
      </section>
    );

  function update(key, value) {
    setProfile(stringify({ ...doc, [key]: value }));
  }
  const number = (key, label, initial, constraints) => (
    <NumberSetting
      key={key}
      label={label}
      value={doc[key] ?? initial}
      onChange={(value) => update(key, value)}
      {...constraints}
    />
  );

  return (
    <div className="device-settings">
      <div className="tools spread">
        <span className="muted settings-profile-name">{name}</span>
        <div className="tools">
          {saved && <span className="hint" role="status">Saved</span>}
          <Button disabled={busy} onClick={save}>Save</Button>
        </div>
      </div>
      <div className="settings-pair">
        <section className="box settings-card session-settings">
          <h2>Session</h2>
          <div className="fields">
            {number("minutes", "Session limit (minutes)", 0, { step: "any" })}
            <label>
              Profile player tag
              <input
                key={doc.player_tag ?? ""}
                defaultValue={doc.player_tag ?? ""}
                placeholder="Optional"
                maxLength={21}
                pattern="#?[0289PpYyLlQqGgRrJjCcUuVv]{3,20}"
                onBlur={(event) => {
                  const input = event.currentTarget;
                  if (input.reportValidity()) {
                    const tag = input.value.replace(/^#/, "").toUpperCase();
                    if (tag !== (doc.player_tag ?? "")) update("player_tag", tag);
                  }
                }}
              />
            </label>
          </div>
          <p className="hint">
            Zero means no time limit.
          </p>
          <div className="form-stack">
            {[
              ["resume_queue", "Resume unfinished queue on this device"],
              ["play_again_on_win", "Play again after a win"],
              ["recover_game", "Open the game if it isnâ€™t running"],
              ["notify_goals", "Desktop notifications for completed goals"],
            ].map(([key, label]) => (
              <label key={key} className="checkbox-label">
                <Checkbox
                  checked={doc[key] === true}
                  onCheckedChange={(checked) => update(key, checked)}
                />
                {label}
              </label>
            ))}
          </div>
        </section>
        <section
          className="box settings-card"
          aria-labelledby="device-calibration-title"
        >
          <h2 id="device-calibration-title">Calibration</h2>
          <Button variant="outline" onClick={calibrate}>
            Calibrate touch controls
          </Button>
          <fieldset className="trophy-region">
            <legend>Trophy counter region</legend>
            <p className="hint">
              Bounds in percent of the calibrated game area. Enclose only the
              selected brawler's trophy count in the lobby.
            </p>
            <div className="fields">
              {["Left", "Top", "Right", "Bottom"].map(
                (label, index, labels) => {
                  const bounds = doc.trophy_region ?? [0.36, 0.1, 0.64, 0.33];
                  const isStart = index < 2;
                  const opposite = isStart ? index + 2 : index - 2;
                  return (
                    <NumberSetting
                      key={label}
                      label={label + " (%)"}
                      max={100}
                      value={Math.round(bounds[index] * 100)}
                      validate={(value) => {
                        const bound = value / 100;
                        if (
                          isStart
                            ? bound >= bounds[opposite]
                            : bound <= bounds[opposite]
                        )
                          return `${label} must be ${isStart ? "less" : "greater"} than ${labels[opposite].toLowerCase()}.`;
                      }}
                      onChange={(value) =>
                        update(
                          "trophy_region",
                          bounds.map((coordinate, i) =>
                            i === index ? value / 100 : coordinate,
                          ),
                        )
                      }
                    />
                  );
                },
              )}
            </div>
          </fieldset>
        </section>
      </div>
      <section className="box settings-card">
        <h2>Performance</h2>
        <p className="hint">Changes apply when you next start a session.</p>
        <div className="fields">
          <label>
            Inference device
            <Dropdown
              label="Inference device"
              value={doc.provider ?? "auto"}
              onChange={(value) => update("provider", value)}
              options={providers.filter(([key]) =>
                key === "auto" || key === "cpu" || installed?.includes(key) || key === doc.provider
              ).map(([key, label]) =>
                installed && key !== "auto" && !installed.includes(key)
                  ? [key, label + " (unavailable)", true]
                  : [key, label]
              )}
            />
            {deviceError && <span className="hint" role="status">{deviceError}</span>}
          </label>
          <label>
            Capture
            <Dropdown
              label="Capture"
              value={doc.capture ?? "auto"}
              onChange={(value) => update("capture", value)}
              options={[
                ["auto", "Automatic"],
                ["video", "H.264 video"],
                ["snapshot", "PNG snapshots"],
              ]}
            />
          </label>
          <label>
            Input
            <Dropdown
              label="Input"
              value={doc.input ?? "auto"}
              onChange={(value) => update("input", value)}
              options={[
                ["auto", "Automatic"],
                ["bridge", "Multitouch"],
                ["shell", "ADB gestures"],
              ]}
            />
          </label>
        </div>
        <Disclosure title="Advanced performance">
          <label className="checkbox-label">
            <Checkbox
              checked={doc.low_memory_cpu === true}
              onCheckedChange={(checked) => update("low_memory_cpu", checked)}
            />
            Use less memory during CPU inference
          </label>
          <p className="hint">
            Frees CPU model memory between matches and unloads menu text recognition during sustained combat.
            CPU decisions and the first menu read after combat can take longer.
          </p>
          <div className="fields">
            {number("threads", "CPU inference threads", 4, { min: 1, max: 32 })}
            {number("combat_fps", "Combat FPS", 20, { min: 1, max: 60 })}
            {number("menu_fps", "Menu FPS", 4, { min: 1, max: 10 })}
            {number("ocr_threads", "Menu OCR threads", 2, { min: 1, max: 3 })}
            {number("confidence", "Detection confidence", 0.7, {
              min: 0.01,
              max: 0.99,
              step: 0.01,
            })}
            {number("max_frame_age", "Maximum frame age (s)", 0.7, {
              min: 0.05,
              max: 5,
              step: 0.05,
            })}
            {number("capture_max_dimension", "Video long edge", 0, {
              minNonzero: 320,
              max: 8192,
            })}
            {number("capture_bitrate", "Bitrate (bits/s)", 6000000, {
              min: 250000,
              max: 64000000,
            })}
            {number("reconnect_seconds", "ADB reconnect timeout (s)", 30, {
              max: 120,
            })}
          </div>
          <p className="hint">
            Use zero to start video at the device resolution. PNG captures use the full device resolution.
          </p>
        </Disclosure>
      </section>
      <section className="box settings-card">
        <h2>Diagnostics</h2>
        <label className="checkbox-label">
          <Checkbox
            aria-label="Record diagnostic trace"
            checked={doc.record_trace === true}
            onCheckedChange={(checked) => update("record_trace", checked)}
          />
          Record diagnostic trace
        </label>
        {doc.record_trace && (
          <>
            <p className="hint">
              Records sampled frames and input locally. Uses extra CPU and disk
              space.
            </p>
            <div className="fields">
              {number("record_fps", "Recorded frames per second", 2, {
                min: 1,
                max: 10,
              })}
              {number("record_limit_mb", "Recording limit (MB)", 128, {
                min: 16,
                max: 1024,
              })}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

const styles = [
  [
    "balanced",
    "Balanced",
    "Approach enemies, collect objectives and retreat from nearby threats.",
  ],
  [
    "support",
    "Support",
    "Stay close to allies while collecting objectives and firing at visible targets.",
  ],
  [
    "survive",
    "Survival",
    "Keep distance from enemies and prioritize reachable objectives.",
  ],
  ["custom", "Custom", "Try movement actions in order. Holding position ends the list."],
];
export function Playstyles({ parsed, setProfile, active, busy, task, importStyle }) {
  const { doc, error } = parsed;
  const queue = doc?.queue ?? [{}];
  const priorities = doc?.custom_priorities ?? customActions.map(([action]) => action);
  const holdIndex = priorities.indexOf("hold");
  return (
    <section className="page">
      <div className="tools spread">
        <h1>Playstyles</h1>
        <Button variant="outline" disabled={active || busy || !!error} onClick={() => task(async () => {
          const selected = await importStyle();
          if (!selected) return;
          const library = doc.pyla_styles ?? {};
          if (Object.hasOwn(library, selected.name)) throw new Error("A playstyle with this name already exists.");
          if (Object.keys(library).length >= 32) throw new Error("Remove a playstyle before importing another.");
          const next = stringify({ ...doc, pyla_styles: { ...library, [selected.name]: selected.code } });
          if (new TextEncoder().encode(next).length > 1024 * 1024) throw new Error("This profile is too large to save.");
          setProfile(next);
        })}>Import .pyla</Button>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        <>
          {active && <p role="status">Stop the session to change playstyles.</p>}
          <div className="playstyle-grid">
            {[...styles, ...Object.keys(doc.pyla_styles ?? {}).map(name => ['pyla:' + name, name])].map(([key, title, description]) => {
              const applied =
                queue.length > 0 &&
                queue.every((row) => (row.style ?? "balanced") === key);
              return (
                <article className={key === "custom" ? "box custom-playstyle" : "box"} key={key}>
                  <h2>{title}</h2>
                  {description && <p>{description}</p>}
                  {key === "custom" && (
                    <div className="fields">
                      {priorities.map((action, index) => (
                        <label key={index}>
                          Priority {index + 1}{index > holdIndex && " (skipped)"}
                          <Dropdown
                            label={`Priority ${index + 1}${index > holdIndex ? " (skipped after Hold position)" : ""}`}
                            options={customActions}
                            value={action}
                            disabled={active}
                            onChange={(next) => {
                              const order = [...priorities];
                              order[order.indexOf(next)] = action;
                              order[index] = next;
                              setProfile(stringify({ ...doc, custom_priorities: order }));
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  )}
                  <div className="tools playstyle-actions">
                    <Button
                      variant="outline"
                      disabled={applied || active || !queue.length}
                      onClick={() =>
                        setProfile(
                          stringify({
                            ...doc,
                            queue: queue.map((row) => ({
                              ...row,
                              style: key,
                            })),
                          }),
                        )
                      }
                    >
                      {applied ? "Applied to queue" : "Apply to queue"}
                    </Button>
                    {key.startsWith("pyla:") && (
                      <Button variant="ghost" disabled={active || busy || queue.some(row => row.style === key)}
                        title="Only unused playstyles can be removed" onClick={() => {
                          const library = { ...doc.pyla_styles };
                          delete library[title];
                          setProfile(stringify({ ...doc, pyla_styles: library }));
                        }}>Remove</Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
