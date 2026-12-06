import json
from collections import deque
from contextlib import contextmanager
from datetime import date
from functools import lru_cache

from .settings import GAME_MODES, brawler_key, catalog_by_key

WIN_OUTCOMES = ("win", "rank-1", "trio-rank-1", "trio-rank-2")
WIN_SQL = f"outcome IN {WIN_OUTCOMES}"
LOSS_SQL = "(outcome IN ('loss','trio-rank-4') OR (outcome LIKE 'rank-%' AND outcome!='rank-1'))"
MATCH_DURATION_SQL = "CASE WHEN typeof(seconds) IN ('integer','real') AND seconds > 0 THEN seconds END"
MATCH_TIME_SQL = (
    "CASE WHEN ended GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' "
    "THEN julianday(ended) END"
)
RECORDED_MODES = GAME_MODES[1:]


@contextmanager
def history_snapshot(db):
    db.execute("SAVEPOINT history_query")
    try:
        yield
    finally:
        db.execute("RELEASE history_query")


@lru_cache(maxsize=512)
def history_brawler_name(value):
    if not value:
        return ""
    row = catalog_by_key().get(brawler_key(value))
    return row["name"] if row else value


def history_page(db, query):
    mode = query.get("mode", "all")
    game_mode = query.get("game_mode", "all")
    view = query.get("view", "matches")
    sort = query.get("sort", "matches")
    name = query.get("name", "")
    page = query.get("page", 0)
    limit = query.get("limit", 50)
    snapshot = query.get("snapshot")
    account = query.get("account")
    if mode not in ("all", "play", "observe", "legacy"):
        raise ValueError("Unknown history mode")
    if game_mode not in ("all", "unrecorded", *RECORDED_MODES):
        raise ValueError("Unknown game mode filter")
    if view not in ("matches", "brawlers", "sessions") or sort not in (
        "matches",
        "recent",
        "winrate",
        "name",
    ):
        raise ValueError("Unknown history view or sort")
    if not isinstance(name, str) or len(name) > 80:
        raise ValueError("Invalid brawler filter")
    if account is not None and (not isinstance(account, str) or len(account) > 20):
        raise ValueError("Invalid history account")
    if (
        type(page) is not int
        or page < 0
        or type(limit) is not int
        or not 1 <= limit <= 200
    ):
        raise ValueError("Invalid history page")
    if snapshot is not None and (
        type(snapshot) is not int or not 0 <= snapshot <= 2**63 - 1
    ):
        raise ValueError("Invalid history snapshot")
    dates = {}
    for key in ("start", "end"):
        value = query.get(key, "")
        if not isinstance(value, str):
            raise ValueError("History dates must use YYYY-MM-DD")
        if value:
            if len(value) != 10:
                raise ValueError("History dates must use YYYY-MM-DD")
            dates[key] = date.fromisoformat(value).isoformat()
    if dates.get("start", "") > dates.get("end", "9999-12-31"):
        raise ValueError("The start date must precede the end date")
    db.create_function(
        "brawler_group", 1, lambda value: history_brawler_name(value).casefold(), deterministic=True
    )
    with history_snapshot(db):
        if snapshot is None:
            snapshot = db.execute("SELECT coalesce(max(id),0) FROM matches").fetchone()[
                0
            ]
        clauses, values = ["id <= ?"], [snapshot]
        unassigned = "NOT EXISTS (SELECT 1 FROM run_accounts WHERE run=matches.run AND tag<>'')"
        accounts = [
            tag for (tag,) in db.execute(
                "WITH RECURSIVE runs(run) AS ("
                "SELECT min(run) FROM matches UNION ALL "
                "SELECT (SELECT min(run) FROM matches WHERE run > runs.run) "
                "FROM runs WHERE run IS NOT NULL) "
                "SELECT coalesce(tag,'') AS account FROM runs LEFT JOIN run_accounts USING(run) "
                "WHERE runs.run IS NOT NULL AND EXISTS (SELECT 1 FROM matches WHERE run=runs.run AND id<=?) "
                "UNION SELECT '' WHERE EXISTS (SELECT 1 FROM matches WHERE run IS NULL AND id<=?) "
                "ORDER BY account",
                (snapshot, snapshot),
            )
        ]
        if accounts and accounts[0] == "":
            accounts.append(accounts.pop(0))
        game_modes = [
            recorded for recorded in RECORDED_MODES
            if db.execute(
                "SELECT 1 FROM matches WHERE game_mode=? AND id<=? LIMIT 1",
                (recorded, snapshot),
            ).fetchone()
        ]
        if account == "":
            clauses.append(unassigned)
        elif account is not None:
            clauses.append("run IN (SELECT run FROM run_accounts WHERE tag=?)")
            values.append(account)
        if mode != "all":
            clauses.append("mode = ?")
            values.append(mode)
        if game_mode == "unrecorded":
            clauses.append("game_mode IS NULL")
        elif game_mode != "all":
            clauses.append("game_mode = ?")
            values.append(game_mode)
        if name.strip():
            needle = history_brawler_name(name.strip()).casefold()
            spellings = [
                stored for (stored,) in db.execute(
                    "WITH RECURSIVE names(name) AS ("
                    "SELECT min(brawler) FROM matches UNION ALL "
                    "SELECT (SELECT min(brawler) FROM matches WHERE brawler > names.name) "
                    "FROM names WHERE name IS NOT NULL) SELECT name FROM names WHERE name IS NOT NULL"
                )
                if needle in history_brawler_name(stored).casefold()
            ]
            clauses.append("brawler IN (SELECT value FROM json_each(?))")
            values.append(json.dumps(spellings))
        if "start" in dates:
            clauses.append(f"{MATCH_TIME_SQL} >= julianday(?)")
            values.append(dates["start"])
        if "end" in dates:
            clauses.append(f"{MATCH_TIME_SQL} < julianday(?) + 1")
            values.append(dates["end"])
        where = " AND ".join(clauses)
        group_count = {
            "matches": "count(*)",
            "brawlers": "count(DISTINCT brawler_group(brawler))",
            "sessions": "count(DISTINCT coalesce(run,''))",
        }[view]
        total, wins, losses, seconds, row_total = db.execute(
            f"SELECT count(*), coalesce(sum({WIN_SQL}),0), "
            f"coalesce(sum({LOSS_SQL}),0), "
            f"coalesce(sum({MATCH_DURATION_SQL}),0), {group_count} FROM matches WHERE {where}",
            values,
        ).fetchone()
        groups, rows, pyla_details = [], [], {}
        page = min(page, max(0, (row_total - 1) // limit))
        if view == "brawlers":
            order = {
                "matches": "matches DESC",
                "recent": "recent DESC",
                "winrate": "CASE WHEN wins+losses>0 THEN 1.0*wins/(wins+losses) END DESC, matches DESC",
                "name": "name='' ASC",
            }[sort]
            found = db.execute(
                "SELECT min(coalesce(brawler,'')) AS name, count(*) AS matches, "
                f"coalesce(sum({WIN_SQL}),0) AS wins, "
                f"coalesce(sum({LOSS_SQL}),0) AS losses, "
                "coalesce(sum(outcome IN ('draw','trio-rank-3')),0) AS draws, "
                f"sum({MATCH_DURATION_SQL}) AS seconds, "
                f"strftime('%Y-%m-%dT%H:%M:%fZ',max({MATCH_TIME_SQL})) AS ended, "
                f"max({MATCH_TIME_SQL}) AS recent FROM matches WHERE {where} "
                f"GROUP BY brawler_group(brawler) ORDER BY {order},brawler_group(name),name LIMIT ? OFFSET ?",
                [*values, limit, page * limit],
            ).fetchall()
            groups = [
                dict(
                    zip(
                        ("name", "matches", "wins", "losses", "draws", "seconds", "ended"),
                        (history_brawler_name(row[0]), *row[1:-1]),
                    )
                )
                for row in found
            ]
        elif view == "sessions":
            found = db.execute(
                f"SELECT nullif(run,''), strftime('%Y-%m-%dT%H:%M:%fZ',min({MATCH_TIME_SQL})), "
                f"strftime('%Y-%m-%dT%H:%M:%fZ',max({MATCH_TIME_SQL})), count(*), "
                f"coalesce(sum({WIN_SQL}),0), sum({MATCH_DURATION_SQL}), "
                f"min(mode) FROM matches WHERE {where} "
                f"GROUP BY nullif(run,'') ORDER BY max({MATCH_TIME_SQL}) DESC,max(id) DESC LIMIT ? OFFSET ?",
                [*values, limit, page * limit],
            ).fetchall()
            groups = [
                dict(
                    zip(
                        ("run", "first", "last", "matches", "wins", "seconds", "mode"),
                        row,
                    )
                )
                for row in found
            ]
        else:
            confirmed_trophies = {}
            found = db.execute(
                f"SELECT ended,brawler,outcome,{MATCH_DURATION_SQL},mode,game_mode,details,"
                "trophies_before,trophies_after FROM matches "
                "LEFT JOIN pyla_match_details ON pyla_match_details.match_id=matches.id "
                f"LEFT JOIN match_trophies ON match_trophies.match_id=matches.id WHERE {where} "
                f"ORDER BY {MATCH_TIME_SQL} DESC, id DESC LIMIT ? OFFSET ?",
                [*values, limit, page * limit],
            )
            for index, row in enumerate(found):
                rows.append(row[:6])
                if row[6] is not None:
                    pyla_details[index] = json.loads(row[6])
                if row[7] is not None:
                    confirmed_trophies[index] = {"before": row[7], "after": row[8]}
        return {
            "rows": rows,
            "pyla_details": pyla_details,
            "match_trophies": confirmed_trophies if view == "matches" else {},
            "groups": groups,
            "row_total": row_total,
            "view": view,
            "total": total,
            "wins": wins,
            "losses": losses,
            "seconds": seconds,
            "page": page,
            "limit": limit,
            "snapshot": snapshot,
            "accounts": accounts,
            "game_modes": game_modes,
        }


def pyla_trophy_value(value, default=None):
    try:
        return int(float(value))
    except (TypeError, ValueError, OverflowError):
        return default


def trophy_history(db, name=None, account=None, through=None, snapshot=None):
    if name is not None and (not isinstance(name, str) or len(name) > 80):
        raise ValueError("Invalid brawler name")
    if account is not None and (not isinstance(account, str) or len(account) > 20):
        raise ValueError("Invalid trophy account")
    if through is not None and (type(through) is not int or not 0 < through < 2**63):
        raise ValueError("Invalid trophy history cursor")
    if snapshot is not None and (type(snapshot) is not int or not 0 < snapshot < 2**63):
        raise ValueError("Invalid trophy history snapshot")

    all_brawlers = name == ""
    requested = history_brawler_name(name).casefold()
    records = {}
    charts = {}
    selected_keys = {}
    tracked = {}
    totals = {}
    last_by_account = {}
    names_by_account = {}
    utc = "strftime('%Y-%m-%dT%H:%M:%fZ',matches.ended)"
    for match_id, ended, run, brawler, result, tag, before, after, details, on_page in db.execute(
        f"SELECT matches.id,{utc},matches.run,matches.brawler,matches.outcome,"
        "coalesce(run_accounts.tag,''),trophies_before,trophies_after,details, "
        f"(? IS NULL OR ({MATCH_TIME_SQL},matches.id) <= "
        f"((SELECT {MATCH_TIME_SQL} FROM matches WHERE id=?),?)) "
        "FROM matches LEFT JOIN run_accounts USING(run) "
        "LEFT JOIN match_trophies ON match_trophies.match_id=matches.id "
        "LEFT JOIN pyla_match_details ON pyla_match_details.match_id=matches.id "
        "WHERE matches.brawler<>'' AND (trophies_after IS NOT NULL OR json_valid(details)) "
        "AND date(substr(matches.ended,1,10),'+0 days')=substr(matches.ended,1,10) "
        f"AND {utc} GLOB '[0-9][0-9][0-9][0-9]-*' "
        f"AND matches.id <= ? ORDER BY {MATCH_TIME_SQL},matches.id",
        (through, through, through, snapshot if snapshot is not None else 2**63 - 1),
    ):
        if after is None:
            details = json.loads(details)
            if not isinstance(details, dict):
                continue
            before = pyla_trophy_value(details.get("current_trophies"))
            if before is None:
                continue
            after = before + pyla_trophy_value(details.get("trophy_delta"), 0)
        if type(before) is not int or type(after) is not int or min(before, after) < 0:
            continue
        last_by_account[tag] = max(last_by_account.get(tag, 0), match_id)
        if account is not None and tag != account:
            continue
        canonical = history_brawler_name(brawler)
        key = canonical.casefold()
        variants = names_by_account.setdefault(tag, {})
        if key not in variants or match_id < variants[key][0]:
            variants[key] = match_id, canonical
        if not all_brawlers:
            selected = selected_keys.get(tag)
            if selected != key:
                if selected is not None and (selected == requested or (key != requested and key > selected)):
                    continue
                selected_keys[tag] = key
                records.pop(tag, None)
                charts.pop(tag, None)
        if not on_page:
            continue
        delta = after - before
        count = None
        if all_brawlers:
            brawlers = tracked.setdefault(tag, {})
            totals[tag] = totals.get(tag, 0) + after - brawlers.get(key, 0)
            brawlers[key] = after
            after, count = totals[tag], len(brawlers)
        point = ended, run, after, count, delta, result
        if tag not in records:
            records[tag] = deque(maxlen=121)
            if through is None:
                charts[tag] = []
        records[tag].append((match_id, point))
        if through is None:
            charts[tag].append(point)

    accounts = sorted(last_by_account, key=last_by_account.get, reverse=True)
    if account is None:
        account = next(iter(accounts), "")
    variants = {key: name for key, (_, name) in names_by_account.get(account, {}).items()}
    names = sorted(variants.values(), key=str.casefold)
    selected = "" if all_brawlers else variants.get(selected_keys.get(account))

    recent = list(records.get(account, ()))
    older = recent[0][0] if len(recent) > 120 else None
    points = [point for _, point in recent[-120:]]
    return {
        "accounts": accounts, "account": account, "brawlers": names, "selected": selected,
        "points": points, "older": older, "newest": recent[-1][0] if recent else None,
        "snapshot": max(last_by_account.values(), default=None),
        "chart": charts.get(account, []) if through is None else None,
    }
