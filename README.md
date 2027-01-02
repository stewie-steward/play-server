# play-server

One small container that runs three things on a single origin:

- **Session server**: WebSocket relay for lockstep multiplayer (rooms, chat, game sessions, match turns). It contains no game logic.
- **Hub**: the lobby website at `/` (host or join a room, chat, form game sessions, start a game, come back). Its **Games** and **Visuals** tabs are the [game library](https://github.com/stewie-steward/game-library), limited to the games this server offers.
- **Game host**: serves browser games from GitHub repos under `/<game-id>/`.

Because hub, games and WebSocket share one origin, every page shares the same `localStorage` (player id and name) and there is no CORS to configure.

**You came here from the Host button of a game?** The games on GitHub Pages have no server behind them, so they cannot connect players. Run this one (see Quick start, or the container under Deploying), open its address in the browser and send your friends the room code: Host and Join in the games' menus then lead into its lobby.

## Quick start

```sh
npm ci
npm start          # http://localhost:8080
npm test
```

Without a config file the bundled `games.default.json` is used. Games are fetched from GitHub at start-up (tarball of the repo at `ref`) into `DATA_DIR/games/<id>` and served from there. If a fetch fails, the last good copy keeps being served.

## Choosing which games the hub offers: `games.json`

```json
{
  "games": [
    {
      "id": "col-strat",
      "name": "Col Strat",
      "description": "Lane-based military strategy, 1 vs 1",
      "repo": "stewie-steward/col-strat",
      "ref": "main",
      "enabled": true,
      "players": { "min": 2, "max": 2 },
      "mode": "versus"
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | URL segment, `a-z 0-9 -`. The game is served at `/<id>/`. |
| `repo` / `ref` | GitHub `owner/name` (public) and branch, tag or commit. `dir` can be used instead of `repo` to serve a local folder. |
| `enabled` | `false` hides the game from the hub and from the URL space. |
| `players.min/max` | The hub refuses to start a game session outside this range (max 16). |
| `multiplayer` | Optional. Left out, the server detects it: a game whose `index.html` loads `mp.v1.js` can be played in a game session, any other game is served as before but listed as "single player only" (otherwise every player would get a separate game). `true` / `false` overrides the detection. |
| `options` | What the leader chooses for the session, a list of `{ "id", "label", "values": [["easy","Easy"],["hard","Hard"]], "def": "easy" }` (at most 8). The game gets it as `match.state.options`. |
| `picks` | The same kind of list, but every player chooses for themselves (deck, hero, army). The game gets it as `match.state.players[i].pick`. |
| `bots` | `true`: the leader may fill seats with computer players (easy, normal, hard). They count as players; the game's own simulation plays them on every client (`players[i].bot`). |
| `turnMs` | Length of a turn, `100` (default) or `50` for action games. |
| `startWait` | Seconds a match waits for slow pages after the first player is there (default 15; games with a big download need more). |
| `mode` | `versus`: every player is a team of their own. `coop`: everybody on one team. `teams`: players pick a team in the game session (at least two teams needed to start). |

The game's `index.html` must be at the repo root of `ref` and must use relative paths (Godot web builds: `ref` is the branch with the build; their `.wasm` and `.pck` files are served compressed). Reload after editing the file with `kill -HUP <pid>` (or `docker kill -s HUP <container>`), or just restart.

## Deploying (Docker Swarm)

Image: `ghcr.io/stewie-steward/play-server:latest` (linux/amd64 and linux/arm64), built by CI on every push to `main`.

1. Copy `games.default.json` to `games.json` and edit it, then adapt `stack.example.yml` (proxy network, labels) and run `docker stack deploy -c stack.example.yml play`.
2. The container speaks plain HTTP and WebSocket on port 8080 and exposes `/health`. **TLS is the reverse proxy's job, and the proxy must pass WebSocket upgrades** (`Upgrade` and `Connection` headers) for the path `/ws`. Traefik and Caddy do this by default, nginx needs `proxy_http_version 1.1` plus the two headers.
3. Run exactly **one replica**: rooms and matches live in memory.
4. An old `games.json` that still has the removed `demo` entry (`dir: public/demo`) keeps working: the game is simply not available and hidden. You can delete the entry.
5. A nightly update is one command, see `scripts/nightly-update.sh`. Rooms, chat and running matches are saved in `DATA_DIR` and go on after the restart: pages reconnect on their own, and the match clock waits up to 20 s for the players who were there.
6. **Mount a volume on `/data` and set `PERSIST=1`** (see `stack.example.yml`). Only then are accounts offered and players told that their match goes on. Without a volume every new container starts empty. Do not set `PERSIST=1` without the volume: accounts would be lost at the next update. The folder must be on a local disk (SQLite), not on a network share.

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | listen port |
| `DATA_DIR` | `/data` | game cache, identity secret, running matches, accounts (mount a volume) |
| `PERSIST` | empty | `1`: `DATA_DIR` is a volume that lasts; switches accounts on |
| `ACCOUNTS` | `1` | `0`: no accounts even with `PERSIST=1` |
| `GAMES_CONFIG` | `/config/games.json` | game list; falls back to the bundled default |
| `PLAY_SECRET` | generated in `DATA_DIR/secret` | signs player tokens; keep it stable so players stay recognised after restarts |
| `TRUST_PROXY` | `0` | `1`: use `X-Forwarded-For` / `X-Forwarded-Host` |
| `ALLOWED_ORIGINS` | empty | extra WebSocket origins; by default the `Origin` host must equal the `Host` |
| `REFRESH_HOURS` | `0` | re-fetch games (and the library) every N hours |
| `GAME_LIBRARY` | `stewie-steward/game-library` | the Games and Visuals tabs: `owner/name[@ref]`, a local folder (`./…` or `/…`), or `off` |
| `MAX_CONN_PER_IP` | `30` | WebSocket connections per client address |
| `GITHUB_TOKEN` | empty | only for private game repos |
| `GAME_ARCHIVE_URL` | codeload.github.com | template `{repo}` `{ref}` for the tarball download |

## Accounts (optional, only with `PERSIST=1`)

Guests play as before. An account is a unique name (2 to 12 characters, upper and lower case are the same) and a **passkey**: no password, no email. It gives the name, a place on the shared leaderboards and savegames that follow you to other devices. The page is `/account`.

- A login does not expire. The browser keeps its cookie for at most 400 days; every visit renews it.
- Every signed-in session can remove any passkey, and with it every login that came from it.
- A **recovery code** is shown when the account is made. Using it removes all old passkeys and logins (can be switched off) and gives a new code. It cannot be replaced in any other way.
- A device without a passkey or camera signs in **by code**: it shows a code and a QR code, a signed-in device confirms at `/link`.
- Passkeys belong to the address the hub runs on. If that changes, everybody needs the recovery code.
- Data: `DATA_DIR/play.db` (SQLite), one copy per day in `DATA_DIR/backup` (7 kept). To restore, stop the server and copy one over `play.db` (delete `play.db-wal` and `play.db-shm`).

## Leaderboard and savegames

Only for signed-in players to write; everybody can read the lists. A game uses them by passing `online: {...}` to `GameUI.init` (`ui.js`), which loads `/account.v1.js` from the server; without a hub, or with accounts off, nothing of it shows.

- **Leaderboard** per game, best score of each player (or all scores), filtered by rules version and the game's own settings. For the web games the server replays the code with the game's `sim.js` in a child process and takes score, version and filters from it; campaign, daily and multiplayer games are not listed. One entry per game seed. The Godot games cannot be replayed on the server: their scores are marked "not checked". The hub shows all boards at `/leaderboard`; `/<game>/?replay=<id>` opens a replay in the game. An entry with `run` (a Consuming Shadows run, which grows province by province) stays one line and keeps its highest score.
- **Godot games and desktop builds** use the same API through `libs/game-kit/godot/menu/cloud.gd`: the browser with its cookie, a desktop build with a token from "sign in by code" (`/api/account/link/start` also returns the QR code as rows of 0 and 1). A desktop build takes part only with a file `play-server.cfg` (the server's address) next to it; `scripts/build-desktop` in the monorepo makes such builds.
- **Savegames**: the running game and the local best list are kept in step between devices. Each write names the revision it builds on; if two devices differ, the player chooses. A save from a newer game version is never overwritten by an older one.
- 20 MB per account (savegames and replays). "Delete save data" in a game also deletes that game's saves and scores on the server.

| Path | |
|---|---|
| `GET /api/me` | accounts on? who is signed in? |
| `GET /api/scores/<game>` | the list (`version`, `f.<filter>`, `all=1`, `score` for a place) |
| `POST /api/scores/<game>` | `{entries:[{replay}]}` or, for games that are not replayed, `{entries:[{score,version,filters,detail,at}]}` |
| `GET/POST /api/saves/<game>[/<slot>]` | index, read, write `{data,base,version}` |

## Players

- A player id (`pid`) plus a signed token is created on first visit and kept in `localStorage` (`play.identity`). The hub shows the name with the short id (`#A7F3`) next to it. Names are cut to 12 characters.
- Host: the hub creates a room with a 4-character code and an invite link `https://<host>/?join=ABCD` (with QR code). Join: type the code or open the link.
- In a room everybody can chat (the last 50 lines are kept per room, 200 characters per line, plain text only; joins, leaves and match starts show up as grey lines).
- Players form **game sessions** (a game session is the players who play one game together). The leader picks the game and presses Start; the leader is always ready, the others press Ready, and changing the game or its options resets the others. All members are sent straight into the game at `/<game>/?mp=<match id>`. After the match the game session is back in the lobby.
- Links into the hub from a game: `/?host=<game id>` creates a room with a session for that game, `/#join` opens the hub with the code field focused, `/?join=ABCD` joins a room.

## For game authors

A game page loads `/mp.v1.js` (only when opened with `?mp=`, so the same page still works on GitHub Pages; having the file name `mp.v1.js` in the page is also what marks the game as multiplayer-capable) and runs the existing deterministic simulation on every client; the server only orders inputs.

```js
const mp = new MP.Client();
await mp.connect();
const st = await mp.joinMatch(MP.launchId());   // { seed, players:[{slot,name,team,pick,bot}], you, options, turn, turnMs, log }
const drv = mp.driver({
  ticksPerTurn: 6,                  // sim ticks per server turn (100 ms, 60 Hz sim -> 6); pump() spreads them evenly over the turn
  init(st) { /* build the sim from st.seed and st.players */ },
  applyInput(slot, data, turn) { /* sim.act(slot, data) */ },
  tick() { /* sim.step() */ },
  hash() { return sim.hash(); },    // compared between clients every `hashEvery` turns
});
// every frame: drv.pump(dtMs);   to act: mp.input(data);   when over: mp.end(result); mp.backToHub();
```

The server holds turn 0 until every seated player has opened the game page once (or 15 s have passed since the first one), then sends `match.start`; until then `drv.pump` has nothing to run, so show a "waiting for players" state. Late players catch up from the log.

Rules for the sim: seeded RNG only, no wall-clock, no `Math.pow/hypot/sin/cos` in anything that affects state, all player actions go through `applyInput`. Pause is not possible in a lockstep match.

### Wire protocol (JSON text frames, max 4 KB)

Client to server: `hello`, `name`, `room.create|join|leave`, `chat`, `group.create|join|leave|ready|team|pick|game|options|bot|kick|start` ("group" is the wire name of a game session, kept so `mp.v1.js` stays compatible), `match.join|input|hash|end`, `ping`.
Server to client: `welcome`, `room` (full snapshot, sent on every change), `chat.history` (when entering a room) and `chat` (one new line, `{m:{id,t,pid,name,text,sys}}`), `launch`, `match.state`, `match.start`, `turn` (every 100 ms once started and while somebody is connected), `match.presence`, `match.ended`, `desync`, `error`, `kicked`, `server.shutdown`, `pong`.

## Device check

`/spike/` runs a scripted, seeded game on each game's own simulation in the browser and compares the checkpoints with a reference run in node on the server (`/api/spike/<id>`). Open it once on every kind of device (iPhone Safari, Android Chrome, desktop) before trusting lockstep across them.

## Limits and safety

Message cap 4 KB, per-connection rate limit, wrong room codes rate limited per address, 16 players per room, 8 game sessions per room, chat bursts of 4 lines then one per 2 seconds, 300 rooms, idle rooms removed after 2 hours, offline players leave a room after 1 minute (10 minutes during a running match). Static files are served from a whitelist of file types; dotfiles and path traversal are refused. Clients are trusted: this is a relay for friends, not an anti-cheat system.
