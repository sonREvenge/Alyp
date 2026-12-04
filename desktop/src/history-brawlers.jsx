import React from "react";
import { Gamepad2 } from "lucide-react";
import { brawlersByKey } from "./brawler-catalog";
import { rosterKey } from "../roster.cjs";
import { recordedDuration, recordedTime } from "./history-time";

export function BrawlerHistory({ groups }) {
  return (
    <ul className="history-brawlers" aria-label="Brawler statistics">
      {groups.map((group) => {
        const icon = brawlersByKey.get(rosterKey(group.name || ""))?.icon;
        const decided = group.wins + group.losses;
        const unknown = group.matches - decided - group.draws;
        const duration = recordedDuration(group.seconds);
        return (
          <li key={group.name}>
            <article aria-label={group.name || "Unknown brawler"}>
              <div className="history-brawler-name">
                {icon ? (
                  <img src={"brawlers/" + icon} alt="" loading="lazy" />
                ) : (
                  <Gamepad2 aria-hidden="true" />
                )}
                <h2>{group.name || "Unknown brawler"}</h2>
              </div>
              <dl>
                {[
                  ["Matches", group.matches],
                  ["Wins", group.wins],
                  ["Losses", group.losses],
                  [
                    "Win rate",
                    decided
                      ? Math.round((100 * group.wins) / decided) + "%"
                      : "—",
                  ],
                ].map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              <div className="history-brawler-meta">
                {group.draws > 0 && <span>{group.draws} {group.draws === 1 ? "draw" : "draws"}</span>}
                {unknown > 0 && <span>{unknown} {unknown === 1 ? "unknown result" : "unknown results"}</span>}
                {duration && <span>{duration} recorded</span>}
                <span>
                  Last played{" "}
                  {group.ended ? (
                    <time dateTime={group.ended}>
                      {recordedTime(group.ended)}
                    </time>
                  ) : (
                    "—"
                  )}
                </span>
              </div>
            </article>
          </li>
        );
      })}
    </ul>
  );
}
