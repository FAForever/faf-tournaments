# Running FAF Tournaments

How to run the site, its settings, how to update it and how it is built. The [README](../README.md) says what it does.

Plain Node.js: no framework, no database server, no build step and no runtime dependencies. It is `server.js`, a few modules and one JSON file.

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

## Settings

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
| `docs/` | This file, and the [reference](reference.md): how each feature works in detail, and the architecture notes. |

All data is one JSON file, written shortly after each change; images are files beside it. FAF tokens and everything from Discord are encrypted in it.

For development, `npm run check` checks that every file parses and `npm run typecheck` runs TypeScript over the annotated files. Neither is needed to run the site.
