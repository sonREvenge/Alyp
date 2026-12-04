import { useEffect, useState } from "react";
import { Bot, Send } from "lucide-react";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { PanelState } from "./panel-state";
import { Dropdown } from "./dropdown";
import { errorMessage as message } from "./error-message";

const alertOptions = [
  ["goal_alerts", "AlertsEnabled", "Goal alerts by direct message"],
  [
    "failure_alerts",
    "FailureAlertsEnabled",
    "Session failure alerts by direct message",
  ],
];

const liveStates = new Set(["Connecting", "Connected", "Reconnecting", "Stopping"]);
const reportIntervals = [0, 5, 15, 30, 60].map((minutes) => [
  String(minutes), minutes === 0 ? "Off" : `Every ${minutes} minutes`,
]);

export function Integrations({ request, serial, profile, minimized }) {
  const [states, setStates] = useState(null);
  const [statusError, setStatusError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(null);
  const [settingsError, setSettingsError] = useState("");
  const [settingsAttempt, setSettingsAttempt] = useState(0);
  const monitor = !states || liveStates.has(states.discord) || liveStates.has(states.telegram);
  useEffect(() => {
    if (!monitor || minimized || busy) return;
    let disposed = false,
      timer;
    async function poll() {
      try {
        const result = await request("bots");
        if (!disposed) {
          setStates(result);
          setStatusError("");
        }
      } catch (error) {
        if (!disposed) setStatusError(message(error));
      } finally {
        if (!disposed) timer = setTimeout(poll, 1500);
      }
    }
    poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [request, monitor, minimized, busy]);
  useEffect(() => {
    let disposed = false;
    request("integrationSettings")
      .then((saved) => {
        if (!disposed) setSettings(saved);
      })
      .catch((error) => {
        if (!disposed) setSettingsError(message(error));
      });
    return () => {
      disposed = true;
    };
  }, [request, settingsAttempt]);
  function remember(platform, field, value) {
    request("saveIntegrationSetting", { platform, field, value }).catch(
      (error) => setError(message(error)),
    );
  }
  async function storeToken(form, platform, save) {
    const input = form.elements.token;
    setBusy(true);
    setError("");
    try {
      await request(save ? "saveBotToken" : "forgetBotToken", {
        platform,
        ...(save ? { token: input.value } : {}),
      });
      setSettings(previous => ({
        ...previous,
        [platform]: { ...previous[platform], hasToken: save },
      }));
      input.value = "";
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  async function toggle(event, platform, running) {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setError("");
    try {
      if (running) {
        setStates(await request("botStop", { platform }));
      } else {
        const config = Object.fromEntries(new FormData(form));
        for (const [field] of alertOptions)
          config[field] = settings[platform]?.[field] === true;
        config.report_minutes = settings[platform]?.report_minutes ?? 0;
        setStates(await request("botStart", { platform, serial, profile, config }));
        form.elements.token.value = "";
      }
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <p className="hint">
        {serial
          ? "Start uses the current dashboard queue on the device connected to this bot."
          : "Select an Android device in Dashboard to start a bot."}{" "}
        Closing Alyp disconnects its bots.
      </p>
      {(error || statusError) && (
        <p role="alert" className="error">
          {error || statusError}
        </p>
      )}
      {settingsError ? (
        <PanelState error action={
          <Button variant="outline" onClick={() => {
            setSettingsError("");
            setSettingsAttempt(attempt => attempt + 1);
          }}>Retry</Button>
        }>
          Could not load integration settings. {settingsError}
        </PanelState>
      ) : !settings && <PanelState loading>Loading integrations…</PanelState>}
      {settings && (
        <div className="panel-grid">
          {[
            ["discord", "Discord", Bot],
            ["telegram", "Telegram", Send],
          ].map(([id, name, Icon]) => {
            const state = states?.[id] || (states ? "Stopped" : "Checking status…");
            const running = liveStates.has(state);
            const device = states?.[id + "Device"];
            return (
              <form
                className="box settings-card"
                key={id}
                onSubmit={(event) => toggle(event, id, running)}
              >
                <h2>
                  <Icon size={18} /> {name}
                </h2>
                <p className="hint">
                  {id === "discord"
                    ? "Invite the bot to your server with application commands enabled, then use /alyp."
                    : "Create the bot with BotFather. Send commands in a private chat with it."}
                </p>
                {running && device && (
                  <p className="hint">
                    Android device <code>{device}</code>
                    {serial && device !== serial && `. Reconnect this bot to use ${serial}.`}
                  </p>
                )}
                <div className="form-stack">
                  <label>
                    Bot token
                    <input
                      name="token"
                      type="password"
                      autoComplete="off"
                      required={!settings[id]?.hasToken}
                      placeholder={settings[id]?.hasToken ? "Use saved token" : undefined}
                      disabled={running || busy}
                    />
                  </label>
                  {!running && (settings.canSaveToken || settings[id]?.hasToken) && (
                    <div className="tools">
                      {settings.canSaveToken && (
                        <Button type="button" variant="outline" disabled={busy}
                          onClick={event => storeToken(event.currentTarget.form, id, true)}>
                          Save token on this device
                        </Button>
                      )}
                      {settings[id]?.hasToken && (
                        <Button type="button" variant="ghost" disabled={busy}
                          onClick={event => storeToken(event.currentTarget.form, id, false)}>
                          Forget saved token
                        </Button>
                      )}
                    </div>
                  )}
                  <label>
                    Authorized user ID
                    <input
                      name="owner"
                      defaultValue={settings[id]?.owner ?? ""}
                      inputMode="numeric"
                      pattern="[1-9][0-9]*"
                      maxLength={20}
                      required
                      disabled={running || busy}
                      onChange={(event) =>
                        remember(id, "owner", event.target.value)
                      }
                    />
                  </label>
                  {id === "discord" && (
                    <label>
                      Server ID
                      <input
                        name="guild"
                        defaultValue={settings[id]?.guild ?? ""}
                        inputMode="numeric"
                        pattern="[1-9][0-9]*"
                        maxLength={20}
                        required
                        disabled={running || busy}
                        onChange={(event) =>
                          remember(id, "guild", event.target.value)
                        }
                      />
                    </label>
                  )}
                  {alertOptions.map(([field, stateKey, label]) => (
                    <label key={field} className="checkbox-label">
                      <Checkbox
                        checked={
                          running
                            ? states[id + stateKey] === true
                            : settings[id]?.[field] === true
                        }
                        disabled={running || busy}
                        onCheckedChange={(checked) => {
                          setSettings((previous) => ({
                            ...previous,
                            [id]: { ...previous[id], [field]: checked },
                          }));
                          remember(id, field, checked === true);
                        }}
                      />
                      {label}
                    </label>
                  ))}
                  <label>
                    Private progress reports with preview
                    <Dropdown
                      label={`${name} progress reports`}
                      value={String(running ? states[id + "ReportMinutes"] ?? 0 : settings[id]?.report_minutes ?? 0)}
                      options={reportIntervals}
                      disabled={running || busy}
                      onChange={(value) => {
                        const minutes = Number(value);
                        setSettings((previous) => ({
                          ...previous,
                          [id]: { ...previous[id], report_minutes: minutes },
                        }));
                        remember(id, "report_minutes", minutes);
                      }}
                    />
                  </label>
                </div>
                {states?.[id + "Alert"] && (
                  <p className="error" role="alert">
                    {states[id + "Alert"]}
                  </p>
                )}
                <div className="tools spread">
                  <span role="status">{state}</span>
                  <Button
                    type="submit"
                    disabled={
                      !states || busy || (!running && !serial) || state === "Stopping"
                    }
                  >
                    {running ? "Disconnect" : "Connect"}
                  </Button>
                </div>
              </form>
            );
          })}
        </div>
      )}
    </>
  );
}
