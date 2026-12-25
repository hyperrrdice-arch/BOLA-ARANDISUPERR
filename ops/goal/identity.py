"""Cocokkan dua tim berurutan, kompetisi, musim dan waktu tanpa fuzzy match."""
import json
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).parent


def moment(value):
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("Waktu tanpa zona")
    return stamp.astimezone(timezone.utc)


def norm(name):
    return "".join(c for c in unicodedata.normalize("NFKD", name or "").casefold() if c.isalnum())


def names(game, side):
    return {norm(game.get(side + "TeamName")),
            norm((game.get(side + "Team") or {}).get("name"))} - {""}


def regulation(game):
    if game["matchStatus"] != "FINISHED":
        return None
    scores = []
    for side in ("home", "away"):
        ft = str(game.get(side + "TeamFtScore"))
        if not ft.isascii() or not ft.isdigit() or int(ft) > 40 or ft != str(game.get(side + "TeamScore")):
            return None
        if any(game.get(side + "Team" + s + "Score") not in (None, "", "0", 0) for s in ("Extra", "Penalty")):
            return None
        scores.append(int(ft))
    return tuple(scores)


def team(fixture, side, registry):
    source = {"sm": "sportmonks", "mt": "thestats", "fd": "football-data"}.get(fixture["match_id"].split("_")[0])
    entry = registry.get((source, fixture[side + "_team_id"]))
    if not entry or entry.get("contested_name"):
        return None, set()
    variants = [fixture[side + "_team_name"], *entry["aliases"]]
    return entry["canonical_id"], {norm(x) for x in variants} - {""}


def candidates(fixtures, predictions, games, registry, persisted):
    leagues = json.loads((HERE / "leagues.json").read_bytes())
    aliases = {tuple(row) for row in json.loads((HERE / "aliases.json").read_bytes())}
    competitions = {(r["goal_country"], r["goal_name"], r["goal_id"]):
                    (r["app"], r["local_country"], r["local_league"]) for r in leagues}
    index = defaultdict(list)
    for gid, g in games.items():
        league = competitions.get((g["countryName"], g["leagueName"], g["leagueId"]))
        if league and g.get("kickoffUtc"):
            index[league, moment(g["kickoffUtc"])].append(gid)

    # Satu ID hanya boleh menunjuk satu tim, termasuk pemetaan hari sebelumnya.
    forward, reverse = defaultdict(set), defaultdict(set)
    for remote, local, *_ in [*aliases, *persisted]:
        forward[remote].add(local)
        reverse[local].add(remote)
    teams, pairs = {}, {}
    for mid, f in fixtures.items():
        kickoff = moment(f["utc_date"])
        p = predictions.get(mid)
        if p and (moment(p["kickoff_utc"]) != kickoff or p["competition_id"] != f["competition_id"]):
            continue
        sides = [team(f, s, registry) for s in ("home", "away")]
        if any(not cid or not variants for cid, variants in sides) or sides[0][0] == sides[1][0]:
            continue
        teams[mid] = sides
        league = (f["competition_id"], f["competition_country"], f["competition_name"])
        for gid in index[league, kickoff]:
            g = games[gid]
            ids = [g[s + "TeamId"] for s in ("home", "away")]
            if not all(ids) or ids[0] == ids[1]:
                continue
            exact = [bool(names(g, s) & sides[j][1]) for j, s in enumerate(("home", "away"))]
            pairs[mid, gid] = ids, exact
            for j, remote in enumerate(ids):
                if exact[j]:
                    cid = sides[j][0]
                    forward[remote].add(cid)
                    reverse[cid].add(remote)

    options = defaultdict(list)
    for (mid, gid), (ids, exact) in pairs.items():
        f, g = fixtures[mid], games[gid]
        for j, side in enumerate(("home", "away")):
            cid = teams[mid][j][0]
            pair = (ids[j], cid, f[side + "_team_name"], g[side + "TeamName"], g["leagueId"], f["competition_id"])
            if not (exact[j] or pair in aliases) or forward[ids[j]] != {cid} or reverse[cid] != {ids[j]}:
                break
        else:
            options[mid].append((gid, "names" if all(exact) else "alias"))
    return teams, options


def resolve(db, data, fixtures, predictions, games):
    registry = json.loads((data / "team-canonical.json").read_bytes())["teams"]
    members = {(m["system"], m["team_id"]): t for t in registry for m in t["members"]}
    teams, options = candidates(fixtures, predictions, games, members, db.execute("SELECT * FROM goal_team_map"))
    links = json.loads((data / "fixture-links.json").read_bytes())["links"]
    linked = {r[k] for r in links for k in ("twin_id", "canonical_id")}
    blocked = {r[0] for r in db.execute("SELECT source_match_id FROM fixture_aliases UNION SELECT match_id FROM matches "
                                        "UNION SELECT source_match_id FROM fixture_identity_queue WHERE resolved_at IS NULL")}
    occupied, old_pairs = defaultdict(set), defaultdict(set)
    for ts, home, away in db.execute("SELECT kickoff_utc,home_cid,away_cid FROM canonical_fixtures WHERE kickoff_utc IS NOT NULL"):
        occupied[ts[:10]].update((home, away))
    seasons = set(map(tuple, db.execute("SELECT DISTINCT competition_id,season FROM matches")))
    roster = dict(db.execute("SELECT team_id,name FROM teams"))
    # ID numerik lama bisa dipakai lebih dari satu sumber.
    by_id = defaultdict(set)
    for (_, tid), t in members.items():
        by_id[tid].add(t["canonical_id"])
    days = {p["kickoff_utc"][:10] for p in predictions.values()}
    for ts, h, a in db.execute("SELECT utc_date,home_team_id,away_team_id FROM matches"):
        day = ts[:10]
        if day in days:
            occupied[day].update(by_id[h], by_id[a])
            old_pairs[day].add((norm(roster.get(h)), norm(roster.get(a))))
    for mid, f in fixtures.items():
        if mid not in predictions:
            old_pairs[f["utc_date"][:10]].add((norm(f["home_team_name"]), norm(f["away_team_name"])))

    keys = defaultdict(set)
    usage = Counter()
    for mid, p in predictions.items():
        keys[norm(p["home_name"]), norm(p["away_name"]), moment(p["kickoff_utc"])].add(mid)
        usage.update(gid for gid, _ in options.get(mid, []))

    def eligible(mid, gid):
        p, f, g = predictions[mid], fixtures[mid], games[gid]
        kickoff = moment(p["kickoff_utc"])
        day = p["kickoff_utc"][:10]
        if mid in blocked or "goal_" + gid in blocked or mid in linked or usage[gid] != 1:
            return False
        if not mid.startswith("sm_") or (p["competition_id"], str(g["leagueYear"])) not in seasons:
            return False
        if g["matchDate"] != day or kickoff <= moment(p["predicted_at"]) or (kickoff.hour, kickoff.minute) == (0, 0):
            return False
        if f["status"] not in ("scheduled", "NS") or (f["stage_name"] and norm(f["stage_name"]) != norm(g["stageName"])):
            return False
        for j, side in enumerate(("home", "away")):
            cid, variants = teams[mid][j]
            current = roster.get(f[side + "_team_id"])
            if cid in occupied[day] or (current and norm(current) not in variants) or norm(p[side + "_name"]) not in variants:
                return False
        for h in names(g, "home"):
            for a in names(g, "away"):
                if keys[h, a, kickoff] - {mid}:
                    return False
        return not any((h, a) in old_pairs[day] or (a, h) in old_pairs[day]
                       for h in teams[mid][0][1] | names(g, "home")
                       for a in teams[mid][1][1] | names(g, "away"))

    accepted = {}
    counts = Counter()
    for mid, p in predictions.items():
        if p["status"] != "pending" or len(options.get(mid, [])) != 1:
            continue
        gid, method = options[mid][0]
        if regulation(games[gid]) and eligible(mid, gid):
            ids = [cid for cid, _ in teams[mid]]
            accepted[mid] = (gid, method, *ids)
            counts.update((p["kickoff_utc"][:10], cid) for cid in ids)
    return {mid: row for mid, row in accepted.items()
            if all(counts[predictions[mid]["kickoff_utc"][:10], cid] == 1 for cid in row[2:])}
