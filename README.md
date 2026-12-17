# play-server

One small container that runs three things on a single origin:

- **Session server**: WebSocket relay for lockstep multiplayer (rooms, groups, match turns). It contains no game logic.
- **Hub**: the lobby website at `/` (host or join a room, form groups, start a game, come back).
- **Game host**: serves browser games from GitHub repos under `/<game-id>/`.

Because hub, games and WebSocket share one origin, every page shares the same `localStorage` (player id and name) and there is no CORS to configure.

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
      "name": "col strat",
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
| `players.min/max` | The hub refuses to start a group outside this range (max 16). |
| `mode` | `versus`: every player is a team of their own. `coop`: everybody on one team. `teams`: players pick a team in the group (at least two teams needed to start). |

The game's `index.html` must be at the repo root and must use relative paths. Reload after editing the file with `kill -HUP <pid>` (or `docker kill -s HUP <container>`), or just restart.

## Deploying (Docker Swarm)

Image: `ghcr.io/stewie-steward/play-server:latest` (linux/amd64 and linux/arm64), built by CI on every push to `main`.

1. Copy `games.default.json` to `games.json` and edit it, then adapt `stack.example.yml` (proxy network, labels) and run `docker stack deploy -c stack.example.yml play`.
2. The container speaks plain HTTP and WebSocket on port 8080 and exposes `/health`. **TLS is the reverse proxy's job, and the proxy must pass WebSocket upgrades** (`Upgrade` and `Connection` headers) for the path `/ws`. Traefik and Caddy do this by default, nginx needs `proxy_http_version 1.1` plus the two headers.
3. Run exactly **one replica**: rooms and matches live in memory.
4. A nightly update is one command, see `scripts/nightly-update.sh`. A restart re-fetches all games and **drops running rooms and matches**; connected pages reconnect on their own and land in an empty hub.

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | listen port |
| `DATA_DIR` | `/data` | game cache and the identity secret (mount a volume) |
| `GAMES_CONFIG` | `/config/games.json` | game list; falls back to the bundled default |
| `PLAY_SECRET` | generated in `DATA_DIR/secret` | signs player tokens; keep it stable so players stay recognised after restarts |
| `TRUST_PROXY` | `0` | `1`: use `X-Forwarded-For` / `X-Forwarded-Host` |
| `ALLOWED_ORIGINS` | empty | extra WebSocket origins; by default the `Origin` host must equal the `Host` |
| `REFRESH_HOURS` | `0` | re-fetch games every N hours |
| `MAX_CONN_PER_IP` | `30` | WebSocket connections per client address |
| `GITHUB_TOKEN` | empty | only for private game repos |
| `GAME_ARCHIVE_URL` | codeload.github.com | template `{repo}` `{ref}` for the tarball download |

## Players

- A player id (`pid`) plus a signed token is created on first visit and kept in `localStorage` (`play.identity`). No login. The hub shows the name with the short id (`#A7F3`) next to it. Names are cut to 12 characters.
- Host: the hub creates a room with a 4-character code and an invite link `https://<host>/?join=ABCD` (with QR code). Join: type the code or open the link.
- In a room, players form groups, the leader picks the game and presses Start. All members are sent to `/<game>/?mp=<match id>`. After the match the group is back in the lobby.

## For game authors

A game page loads `/mp.v1.js` and runs the existing deterministic simulation on every client; the server only orders inputs.

```js
const mp = new MP.Client();
await mp.connect();
const st = await mp.joinMatch(MP.launchId());   // { seed, players:[{slot,name,team}], you, options, turn, log }
const drv = mp.driver({
  ticksPerTurn: 6,                  // sim ticks per 100 ms server turn (60 Hz sim -> 6)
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

Client to server: `hello`, `name`, `room.create|join|leave`, `group.create|join|leave|ready|team|game|options|kick|start`, `match.join|input|hash|end`, `ping`.
Server to client: `welcome`, `room` (full snapshot, sent on every change), `launch`, `match.state`, `match.start`, `turn` (every 100 ms once started and while somebody is connected), `match.presence`, `match.ended`, `desync`, `error`, `kicked`, `server.shutdown`, `pong`.

## Device check

`/spike/` runs a scripted, seeded game on each game's own simulation in the browser and compares the checkpoints with a reference run in node on the server (`/api/spike/<id>`). Open it once on every kind of device (iPhone Safari, Android Chrome, desktop) before trusting lockstep across them.

## Limits and safety

Message cap 4 KB, per-connection rate limit, wrong room codes rate limited per address, 16 players per room, 8 groups per room, 300 rooms, idle rooms removed after 2 hours, offline players leave a room after 1 minute (10 minutes during a running match). Static files are served from a whitelist of file types; dotfiles and path traversal are refused. Clients are trusted: this is a relay for friends, not an anti-cheat system.
