# FAF Tournaments

The tournament website of the [Forged Alliance Forever](https://www.faforever.com) community: signups, brackets, Swiss rounds, map vetoes, chat and results in one place, with FAF login and FAF ratings.

Live at **[tournaments.faforever.com](https://tournaments.faforever.com)**.

![A double elimination bracket](docs/images/bracket.png)

## What it does

| Area | What you get |
|---|---|
| **Formats** | Single and double elimination, Swiss (record cuts, deciders, a final or playoffs after it), FFA lobbies (points or knockout). 1v1 up to 6v6. Divisions (King and Prince brackets), qualifiers that invite into a main event, top seeds picking their opponents. |
| **Teams** | Open teams (create, join, invite) or a captains draft: snake orders, captains voted in by the players, or a bounty auction. Seeding by FAF rating, at random or by hand. |
| **Matches** | Check-in, players reporting their own results with FAF replay IDs, forfeits, corrections, best-of per round or per match, match times agreed by the players, multi-day events. |
| **Maps** | Map pools per round and per match length, map vetoes with bans and picks (Team A by rating, at random, set by the organizer or decided by a roll), faction vetoes, map previews. |
| **Community** | A chat for every tournament and match (organizer pings, `!roll`), a link to a Discord channel, predictions, a Hall of Fame, livestreams, player cards, a casters page, streamer mode, a Stats tab after the end. |
| **Organizing** | Tournament proposals, publishing only once a second account approves, series, format presets, rewards by place, scheduled publishing, bans, an audit log, Challonge import. |

![The Swiss overview](docs/images/swiss.png)

## Roles

Everything is by FAF login.

| Role | Who | Can |
|---|---|---|
| Site admin | Added in `/siteadmin` | Everything, including deleting. |
| Tournament director | Added by site admins | Run every official tournament, approve publishing, take over proposed tournaments, ban accounts. |
| Organizer | Whoever creates a tournament (with hosting rights), and anyone they add | Run that tournament: format, players, results, maps, chat. |
| Caster | Added by a tournament's organizers, or signs up on `/casters` with the caster role | See everything on the tournaments they cast (every chat, hidden maps, vetoes), without organizer powers. |
| Captain | Leads a team | Draft, invite teammates, ban and pick maps, report results. |
| Player | Any FAF account | Sign up, play, chat, predict, propose a tournament. |
| Everyone | No login needed | Read everything public. |

Hosting rights and the caster, editor and importer roles are requested on the site and granted in `/siteadmin`.

---

How to run it, its settings and how it is built: [docs/running.md](docs/running.md). How each feature works in detail: [docs/reference.md](docs/reference.md).
