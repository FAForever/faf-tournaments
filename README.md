# FAF Tournaments

The tournament website of the [Forged Alliance Forever](https://www.faforever.com) community: signups, brackets, Swiss rounds, map vetoes, chat and results in one place, with FAF login and FAF ratings.

Live at **[tournaments.faforever.com](https://tournaments.faforever.com)**.

Plain Node.js: no framework, no database server, no build step and no runtime dependencies. It is `server.js`, a few modules and one JSON file.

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

## Run it

```
docker compose up -d
```

Point the `REPO` line in `docker-compose.yml` at your fork. The container clones the repo at start and runs `server.js` on port 8090. Data lives in the `faf_tourney_data` volume and survives restarts.

**On FAF's cluster** the site runs from the image in `Dockerfile` (`apps/faf-tournaments` in [FAForever/gitops-stack](https://github.com/FAForever/gitops-stack)):

- **Releasing is pushing to `main`.** The Image workflow checks that every file parses, builds `faforever/faf-tournaments:latest` and the cluster swaps the container within a few minutes.
- **Rolling back:** every image is also tagged with its commit (12 characters of the hash). Point `latest` back at the previous one, or revert the commit on `main`.
- **Health:** `GET /healthz` answers `ok`. If the data folder can't be written, it still answers 200 but says `ok (saving fails: ...)`, writes it in the log and shows site admins and directors a red banner.
- **Data:** `db.json` and the image folders, on a volume at `/data`. A save still waiting when the container stops is written first.

### Settings

| Variable | What it is |
|---|---|
| `PORT` | HTTP port (default 8090). |
| `DATA_DIR` | Where `db.json` is kept (default `./data`). |
| `ADMIN_PASSWORD` | Makes the first site admin (below). |
| `FAF_CLIENT_ID`, `FAF_CLIENT_SECRET` | FAF login (OAuth). The secret never goes in the repo. |
| `FAF_REDIRECT_URI` | Exactly as registered with FAF, e.g. `https://your.host/auth/faf/callback`. |
| `FAF_HYDRA_HOST`, `FAF_API_HOST` | Optional. FAF's login server and API (default `hydra.faforever.com`, `api.faforever.com`; `.xyz` on FAF's test cluster). |
| `MAP_IMG_DIR`, `CARD_IMG_DIR`, `DESC_IMG_DIR`, `ARTICLE_IMG_DIR` | Optional. Where uploaded images go (default: folders inside `DATA_DIR`). |
| `DISCORD_BOT_TOKEN` | Optional. The Discord bot for the chat link. Without it there is no link. |
| `DISCORD_GUILD_ID` | Optional. The FAF Discord's id, only needed when the bot is in more than one server. |
| `SITE_URL` | Optional. The site's address in links it posts elsewhere (default: taken from `FAF_REDIRECT_URI`). |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `YOUTUBE_API_KEY` | Optional fallbacks for "live now" on livestreams. Normally set in `/siteadmin` -> Livestreams, which wins. |
| `LIVE_TWITCH_EVERY_S`, `LIVE_YOUTUBE_EVERY_S` | Optional fallbacks. Seconds between two checks of a channel (default 60 and 180). |

FAF login is on only when `FAF_CLIENT_ID`, `FAF_CLIENT_SECRET` and `FAF_REDIRECT_URI` are all set; without them the site falls back to name-only signups, which makes removing them a safe rollback. Secrets go in the stack config, never in the repo.

**First site admin:** log in with FAF, open `/siteadmin` and submit `ADMIN_PASSWORD`. That links your account as a site admin; everyone else is managed from there.

## Updating

Upload the changed files to `main` (directly or by a pull request), keeping the repo's folders (`lib/` files go in `lib/`). On FAF's cluster that is all. With docker compose, restart the container.

If a change doesn't show, switch off "Cache Assets" on the reverse proxy and hard-refresh once (Ctrl+Shift+R).

## How it's built

| Path | What it holds |
|---|---|
| `server.js` | The HTTP server: routes, FAF login, permissions, storage and every action. |
| `lib/` | Brackets, matches and vetoes, Swiss, FFA, teams and drafts, predictions, the Discord bot, schedules. |
| `public/` | The page: plain scripts sharing one scope, and one stylesheet. |
| `challonge.js` | The Challonge import. |
| `docs/` | The [reference](docs/reference.md): how each feature works in detail, and the architecture notes. |

All data is one JSON file, written shortly after each change; images are files beside it. FAF tokens and everything from Discord are encrypted in it.

For development, `npm run check` checks that every file parses and `npm run typecheck` runs TypeScript over the annotated files. Neither is needed to run the site.
