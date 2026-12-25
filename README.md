# BUMP CLUB

**Ready to get bumped?** A multiplayer party game for 2–8 friends, played in the browser on phones and desktops. Make a private room, pick **10, 20 or 30 rounds**, and knock each other out of a shrinking arena. Every round hands out points; the most points at the end of the session wins. Free, no accounts.

```
bump-club/
  client/   React + Vite + TypeScript + Tailwind v4 + Canvas  → deploy to Vercel
  server/   Node + Express + Socket.IO + TypeScript            → deploy to Render or Railway
  e2e/      Real-browser tests (Playwright, Python)
```

---

## How it works

### Sessions

| | |
|---|---|
| **Length** | In the lobby the host picks 10, 20 or 30 rounds (default 10). Everyone sees the choice live. The server rejects any other value, rejects changes from non-hosts, and locks the length once the session starts. |
| **Lifecycle** | `lobby → countdown → playing → round_results → (5 s) → countdown → … → results`. A server-side state machine drives it: each transition is guarded by the current phase, there is at most one transition timer per room, and rounds are recorded strictly in order (1, 2, 3 …) exactly once, so a round can't be skipped, repeated or scored twice. Clients can't advance rounds. |
| **Between rounds** | Round number, round winner, placings, placement points, knockout points, round total and running session total, with a countdown. The next round starts automatically after **5 s** (`ROUND_RESULTS_MS`). The 3 s pre-round countdown is unchanged. |
| **Final leaderboard** | Overall winner, total points, placement points, knockouts, 1st/2nd-place finishes, rounds played, dash hits and dashes — all from the server. The host can start a **new session** (back to the lobby, scores reset) or anyone can leave. |
| **Who plays a round** | Everyone connected when the round starts. Someone who is offline at that moment sits that round out (and is added back when they return). |
| **Pause** | If fewer than 2 players are connected between rounds, the session pauses and resumes by itself (fresh 5 s countdown) when someone comes back. If only one seat is left, the session ends with the rounds played so far. |

### Scoring (per round, all calculated on the server)

| Achievement | Points |
|---|---:|
| 1st place (last one standing) | +3 |
| 2nd place (last one knocked out) | +2 |
| Each credited knockout | +1 |
| 3rd place and below | 0 placement points |

`Round total = placement points + knockout points` · `Session total = sum of round totals`

- **Knockout credit:** a player who leaves the arena is credited to whoever dashed them (directly, or by launching another body into them) within the last **1 second** (`KO_CREDIT_MS`). Walking off alone, the shrinking edge, leaving the room and an expired seat credit nobody. Each victim can produce at most one point.
- **Leaving mid-round:** the leaver is out of that round with 0 placement points; their earlier points stay on the board, marked *left*.
- **Ranking:** points → most 1st places → most knockouts → most 2nd places → join order (stable). Tie-breaks never add points. A round winner and the session winner are shown separately.
- Code: `server/src/game/scoring.ts` (round points) and `server/src/session/Session.ts` (accumulation, ranking, integrity guards).

### Background tabs, AFK and reconnecting

Three separate states, never mixed up:

| State | What happens |
|---|---|
| **Hidden tab / other app** | Nothing changes on the server — you stay connected and in the session. The client stops sending movement (your character stands still and can be bumped like anyone), music pauses. If a phone suspends the page long enough for the socket to drop, the client reconnects and reclaims the seat as soon as the page is visible again. |
| **AFK** | No meaningful input (non-zero movement, dash, a lobby action, or a tap outside a round) for **2 minutes** (`AFK_AFTER_MS`) → an AFK label next to your name. It's information only: no kick, no forfeit, no score change, no fake movement, no invulnerability. Real input clears it immediately; during a round only actual game input counts. |
| **Disconnected** | Socket gone. Seat, identity and points are held for **5 minutes** (`RECONNECT_GRACE_MS`) in the lobby, mid-round, between rounds and on the final screen. A refresh or network recovery resumes the seat with the tab's token; a duplicate tab takes over the seat (newest connection wins) without creating a second player. Mid-round, the disconnected character stays in the arena with no input. When the window ends, the seat is freed (points stay on the board, marked *left*). |

**Late join:** players can join while a session is running (room capacity still applies, spectators included). Anyone who joins during a countdown or a live round *spectates* it: they get the live arena and every event, but the server keeps them out of the round, so they can't move, dash, collide or score. Everyone connected plays from the next round, and points count from the rounds a player actually plays. If a round ends with nobody left from it to beat (everyone else in it left) but the room still has players, it isn't scored and is played again.

**Host recovery:** if the host disconnects they keep host for **60 s** (`HOST_HANDOFF_MS`); after that the earliest-joined connected player becomes *acting host*. When the original host returns they take control back. One recovery timer at a time, so there are never competing hosts. Hosts (acting or not) can only change the lobby settings, start a session and start a new one — nobody can edit scores or skip rounds.

**Seat tokens** are 192-bit random values, stored only as SHA-256 hashes and compared in constant time.

### Keeping sessions across server restarts

Room/session snapshots are saved (debounced, and on shutdown) and restored on boot. Restored players come back disconnected with a fresh 5-minute window; a round that was being played when the server stopped is not scored and is replayed once 2 players are back.

| `SESSION_STORE` | Survives a crash/restart | Survives a redeploy / Render free-plan spin-down |
|---|---|---|
| `file` (default, `./data/sessions.json`) | yes (same machine) | **no** — the disk is wiped |
| `upstash` (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`) | yes | yes |
| `memory` | no | no |

On Render use Upstash (free tier is fine): create a Redis database at upstash.com, copy the **REST URL** and **REST token**, and set `SESSION_STORE=upstash` plus those two in the Render dashboard (`render.yaml` lists them). If `SESSION_STORE=upstash` is set but the URL/token is missing or not `https://`, the server logs a warning and falls back to memory. Snapshots contain token hashes, never raw tokens; the server never logs the Upstash token. The file and Upstash stores were tested locally (the Upstash one against a local fake of its REST API) — **not against a real Upstash database**.

### Gameplay

| | |
|---|---|
| **Rooms** | Private 6-character codes and invite links like `/room/K7P2QX`. 2–8 players. Joining is open in the lobby; during a session the room is closed to new players. |
| **Server-authoritative** | Clients send only a movement *direction* and a *dash request*. The server runs physics at 60 Hz (collisions, knockback, cooldowns, arena, eliminations, scoring) and broadcasts snapshots at 30 Hz. |
| **Smooth clients** | Snapshots are buffered and drawn ~90 ms in the past with interpolation; hits and eliminations are delayed by the same amount. |
| **Modes** | 2 players in a round → 1v1 duel (radius 400, closes by 88 s); 3–8 → free-for-all (radius 560, shrinks from 30 s, closes by ~125 s). |
| **Ties** | If the last players go out on the same tick, the one closest to the centre wins, so every round has exactly one winner. |
| **Security** | All payloads validated, per-socket rate limits (sockets that keep flooding are dropped), host-only actions enforced on the server, CORS restricted to `CLIENT_URL`. |

**Controls:** WASD or arrow keys to move, Space / Shift / J / K to dash. On touch devices: floating joystick + **BUMP** button (shows the cooldown).

**Settings** (gear button on the home page, in the lobby and in the HUD), saved in `localStorage` (`bump-club:settings`):

- **Music** and **Sound effects**, switched separately. All audio is generated in the browser (Web Audio API); the music is an original looping track built from synthesised notes — no audio files, no licensed music. Nothing starts before the first tap/click/key (autoplay rules). Music plays only inside a room, pauses while the page is hidden, stops when you leave; one AudioContext and at most one music loop.
- **Joystick size** (Small / Medium / Large) and **opacity** (30–100 %), live preview, *Reset controls to default*. Applies immediately, even mid-round. Size only changes on-screen geometry: the movement vector is always *thumb offset ÷ stick travel*, so speed, acceleration, dash and server physics are identical at every size. The reserved control area grows with the stick and the safe-area insets, so it never covers the arena, HUD or BUMP button.

---

## 1. Install

Requires **Node 20+**.

```bash
git clone <your-repo-url> bump-club
cd bump-club
npm run install:all        # installs server/ and client/ dependencies
cp server/.env.example server/.env
cp client/.env.example client/.env
```

## 2. Run the backend locally

```bash
npm run dev:server         # http://localhost:3001  (health check: /health)
```

The minimum is 2 players (1v1). To test alone, open two tabs.

## 3. Run the frontend locally

In a second terminal:

```bash
npm run dev:client         # http://localhost:5173
```

## 4. Test multiplayer with browser tabs

Each **tab** is a separate player, because sessions are stored in `sessionStorage`.

1. Open `http://localhost:5173` and click **Create room**.
2. Click **Copy invite link** and open it in 1 more tab for a 1v1, or up to 7 more (or another browser or an incognito window). Give each a different name.
3. Mark the guests ready, then click **Start match** as the host.
4. Switch between tabs to control each player. Background tabs stop sending input, which is expected.

**Phones on the same Wi-Fi:** the Vite dev server listens on your LAN IP. Open `http://<your-computer-ip>:5173` on the phone and add that origin to `CLIENT_URL` in `server/.env`, e.g. `CLIENT_URL=http://localhost:5173,http://192.168.1.20:5173`. When `VITE_SERVER_URL` is empty in dev, the client connects to `<same-host>:3001` automatically.

### Automated tests

```bash
npm test                   # server: everything below (~3 min)
npm run test:unit --prefix server         # scoring, session, room state machine, stores (~10 s)
npm run test:integration --prefix server  # multiplayer regression with real Socket.IO clients (~100 s)
npm run test:sessions --prefix server     # full 10-round session, reconnects, AFK, restart persistence (~60 s)
npm test --prefix client   # settings, audio on/off + AudioContext lifecycle, joystick maths, render loop + frame drawing, input while offline, request/link-check guards
```

- **Unit** (`server/tests/unit/`): round scoring on the real `GameEngine` (3/2/0, +1 per KO, worked examples, no credit for walk-offs / shrinking edge / late falls / leaving, no double credit); `Session` (10/20/30 only, accumulation, in-order exactly-once rounds, ranking and tie-breaks, reset, JSON round-trip); `Room` state machine (host-only config, round loop timing, no extra round, pause/resume, seat expiry, host handoff + recovery, AFK, restart restore, tokens hashed); stores (file atomic write, Upstash REST against a local fake, config fallbacks).
- **Integration** (`server/tests/multiplayer.test.ts`): rooms, 2–8 players, input, dash, collisions, eliminations, placement points, 5 s auto-advance, seat held on disconnect, refresh resume, forged tokens, host handoff, arena shrink, two rooms in parallel, duels.
- **Sessions** (`server/tests/sessions.test.ts`, shortened timers via env): configuration rules over sockets, a complete 10-round session with a refresh between rounds, duplicate tabs, mid-round reconnect, AFK, and a server restart with the file store.

Real-browser tests (Playwright + Chrome; server on :3001, built client on :4173). The simplest way is `bash e2e/run_all.sh`: it builds once, gives each test its own fresh server, and prints which settings each test ran under. Most run under the production defaults; a few use test-only overrides (shorter timers, or a raised room-creation limit for `arena_preview_loop_test`, which opens 7 rooms in a minute from one browser). To run one by hand:

```bash
npm run build --prefix server && SESSION_STORE=memory AFK_AFTER_MS=6000 PORT=3001 CLIENT_URL=http://localhost:4173 node server/dist/index.js &
cd client && VITE_SERVER_URL=http://localhost:3001 npm run build && npx vite preview --port 4173 &
pip install playwright && python -m playwright install chromium
python e2e/session_browser_test.py   # full 10-round session: lobby, AFK label, hidden tab, results, final (needs AFK_AFTER_MS=6000)
python e2e/browser_test.py           # 1v1 + 4 players (2 desktop, iPhone portrait, Pixel landscape), leave/rejoin, refresh, host leaves
python e2e/v2_features_test.py       # settings, audio, joystick sizes/opacity, multi-touch, rotation, round results on phones
python e2e/render_loop_browser_test.py  # game canvas: ~60 draws/s while live (also on high-refresh), stops between rounds
python e2e/arena_preview_loop_test.py   # home-page preview: exactly one animation loop, none left after leaving (server needs MAX_ROOM_CREATES_PER_MINUTE=20)
python e2e/stage1_overlay_audio_test.py # overlays without backdrop blur; AudioContext suspended when hidden / out of a room
python e2e/debug_overlay_test.py        # ?debug=1 performance overlay: off by default, live numbers, survives refresh, ?debug=0
```

`e2e/connection_reliability_test.py` runs its own server on :3002 behind a TCP proxy on :3001 that it cuts, black-holes and filters (WebSockets blocked, join while offline, network drop mid-round, dead connection after the background). Stop the :3001 server above first, keep the client preview (built for :3001), then `python e2e/connection_reliability_test.py`.

Which browser runs the tests is decided in one place, `e2e/browser_launch.py`: `E2E_BROWSER` if set (a path to Chrome/Chromium, or `bundled` for Playwright's Chromium), otherwise a system Google Chrome or Chromium (macOS: `/Applications/Google Chrome.app`; Linux: `google-chrome`, `google-chrome-stable`, `chromium` or `chromium-browser` on the PATH), otherwise Playwright's bundled Chromium. Each test prints the browser it used. Example: `E2E_BROWSER=bundled bash e2e/run_all.sh`.

---

## 5. Push to GitHub

```bash
cd bump-club
git init
git add .
git commit -m "BUMP CLUB: multiplayer arena game"
git branch -M main
git remote add origin https://github.com/<you>/bump-club.git
git push -u origin main
```

`.gitignore` already excludes `node_modules`, `dist` and `.env` files.

## 6. Deploy the backend (do this first)

> The Socket.IO server needs a **persistent** process. Don't put it in a Vercel serverless function, because WebSockets and in-memory rooms won't survive there.

### Option A: Render

1. On Render, go to **New → Blueprint**, pick your repo, and it will read `render.yaml`. Or create a **Web Service** by hand:
   - Root directory: `server`
   - Build command: `npm ci --include=dev && npm run build`
   - Start command: `npm start`
   - Health check path: `/health`
2. Environment variables:
   - `NODE_ENV=production`
   - `CLIENT_URL=https://<your-app>.vercel.app` (you can add this after step 7, then redeploy)
   - Don't set `PORT`, because Render provides it.
3. Deploy and note the URL, e.g. `https://bump-club-server.onrender.com`. Open `/health` to check it.

> Render's free tier sleeps after inactivity, so the first connection after a sleep can take about 30–50 s. Use a paid instance if you want it always on.

### Option B: Railway

1. **New Project → Deploy from GitHub repo**, then set the service **Root Directory** to `server`. `server/railway.json` sets the build/start commands and the health check.
2. Variables: `NODE_ENV=production`, `CLIENT_URL=https://<your-app>.vercel.app`. Railway injects `PORT`.
3. **Settings → Networking → Generate Domain**, then note the `https://…up.railway.app` URL.

**Scaling note:** rooms live in one process's memory. Run **one instance** (the default). If you scale horizontally later, you'll need sticky sessions plus a shared adapter such as `@socket.io/redis-adapter` and shared room state.

## 7. Deploy the frontend to Vercel

1. On Vercel, go to **Add New → Project** and import the repo.
2. **Root Directory:** `client`. The Vite framework preset is detected automatically, and `client/vercel.json` sets the build and output.
3. **Environment variable:** `VITE_SERVER_URL=https://bump-club-server.onrender.com` (your backend URL, `https`, no trailing slash).
4. Deploy. `client/vercel.json` rewrites every path to `index.html`, so invite links like `/room/K7P2QX` work on refresh.

> `VITE_*` variables are compiled in at build time. If you change `VITE_SERVER_URL`, **redeploy** the frontend.

## 8. Environment variables

| Where | Variable | Local | Production |
|---|---|---|---|
| server | `PORT` | `3001` | set by Render/Railway |
| server | `CLIENT_URL` | `http://localhost:5173` | `https://<your-app>.vercel.app` (comma-separate multiple, e.g. a custom domain + vercel.app) |
| server | `MIN_PLAYERS` | leave unset (2) | leave unset (2), or raise it to require bigger lobbies |
| server | `NODE_ENV` | — | `production` |
| server | `SESSION_STORE` | leave unset (`file`) | `upstash` (Render free plan wipes the disk) |
| server | `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | — | from your Upstash database (secret — dashboard only, never commit) |
| server | `SESSION_STORE_FILE` | leave unset (`./data/sessions.json`) | — |
| server | `ROUND_RESULTS_MS`, `RECONNECT_GRACE_MS`, `HOST_HANDOFF_MS`, `AFK_AFTER_MS`, `COUNTDOWN_MS` | leave unset (5 s, 5 min, 60 s, 2 min, 3 s) | leave unset |
| server | `ABANDONED_LOBBY_MS`, `IDLE_SOCKET_MS` | leave unset (2 min, 5 min) | leave unset |
| server | `CLIENT_LIMITS`, `CLIENT_IP_HEADER`, `TRUST_PROXY_HOPS`, `MAX_ROOMS_PER_CLIENT`, `MAX_ROOM_CREATES_PER_MINUTE`, `MAX_IDLE_CONNECTIONS_PER_CLIENT`, `MAX_CONNECTIONS_PER_CLIENT` | leave unset (on, `cf-connecting-ip`, 2, 10, 6, 20, 100) | leave unset on Render; on a host not behind Cloudflare set `CLIENT_IP_HEADER=` (empty) and its proxy count; see `server/.env.example` |
| server | `METRICS_LOG_MS` | leave unset (60 s) | leave unset |
| server | `METRICS_TOKEN` | — | optional: enables `/health?details=1` with `Authorization: Bearer <token>` (secret — dashboard only, never commit) |
| client | `VITE_SERVER_URL` | `http://localhost:3001` | `https://<your-server-domain>` |

The only secrets are the Upstash token (if you use Upstash) and `METRICS_TOKEN` (if set). The frontend only knows the public server URL.

**Monitoring.** The server logs a `[metrics] {…}` line every minute (event-loop delay, CPU, memory, rooms, players, snapshot delivery, refusals, errors). Add `?debug=1` to the game URL on any device to show a frame-rate / snapshot / round-trip overlay for that tab (`?debug=0` hides it).

## 9. Connect the frontend and backend

1. Backend `CLIENT_URL` = the exact Vercel origin, e.g. `https://bump-club.vercel.app`. Add preview or custom domains comma-separated. **Redeploy or restart** the backend after changing it.
2. Frontend `VITE_SERVER_URL` = the backend origin. **Redeploy** the frontend.
3. Open the site. The homepage badge should say **Servers online**.

Because the backend URL uses `https://`, Socket.IO connects over secure WebSockets (`wss://`) automatically.

## 10. Troubleshooting WebSocket connections

| Symptom | Fix |
|---|---|
| Badge stays on "Connecting…" | Open DevTools → Network → WS. Check that `VITE_SERVER_URL` points to the backend (not the Vercel URL) and that you **redeployed** after setting it. Check that `https://<backend>/health` returns JSON. |
| Console: `CORS` / `Origin … not allowed` | `CLIENT_URL` on the server must exactly match the page origin, including `https://` and with no trailing slash. Add every domain you use (production, custom, preview). |
| Mixed content error | The site is on HTTPS but `VITE_SERVER_URL` is `http://…`. Use `https://`. |
| Works locally, slow first load in prod | Render's free tier is waking up. Wait about 30 s or upgrade. |
| Connection drops every ~60 s behind a proxy | The server pings every 10 s. Make sure your proxy allows WebSocket upgrades and idle timeouts over 30 s. |
| Phone can't connect in local dev | Use your computer's LAN IP, add `http://<ip>:5173` to `CLIENT_URL`, and allow port 3001 through the firewall. |
| "Match already in progress" | Rooms lock while a match runs (no spectator mode). Join after the round, when the host clicks **Play again**. |

You can check server state at `GET /health` → `{ ok, rooms, sockets, uptime }`.

---

## Project layout

```
server/src/
  index.ts                 Express + Socket.IO bootstrap, CORS, /health
  config.ts                env parsing
  game/constants.ts        all gameplay tuning (speeds, cooldowns, arena schedule)
  game/Player.ts           physical player state
  game/Physics.ts          integration, circle collisions, dash knockback
  game/scoring.ts          points (1 per credited KO) + leaderboard ranking
  game/Arena.ts            server-side shrink schedule + warnings
  game/GameEngine.ts       match simulation, eliminations, winner, stats, snapshots
  rooms/Room.ts            membership, host, ready, start/rematch, disconnect grace
  rooms/RoomManager.ts     room codes, fixed-timestep loop, stale-room sweeper
  sockets/socketHandlers.ts event wiring + validation + rate limits
  types/protocol.ts        wire protocol (copied to client/src/types)

client/src/
  pages/HomePage.tsx, RoomPage.tsx
  components/room/LobbyView, GameView, TouchControls, ResultsPanel
  game/GameClient.ts       canvas renderer, effects, HUD updates (no React re-renders per frame)
  game/SnapshotBuffer.ts   snapshot buffer, clock offset, interpolation, delayed events
  game/InputController.ts  keyboard + joystick → throttled input packets
  game/joystick.ts         joystick sizes + size-independent vector maths
  game/scoring.ts          scoring rules text (display only)
  components/Settings.tsx  settings sheet (audio + touch controls)
  services/settings.ts     persisted player settings (single source of truth)
  services/audio.ts        synthesised sound effects + generated music loop
```

`server/src/types/protocol.ts` and `client/src/types/protocol.ts` must stay identical. If you change one, copy it to the other.

**Tuning:** everything gameplay-related lives in `server/src/game/constants.ts`, including `DUEL_PROFILE` and `FFA_PROFILE` (arena size, spawn ring, shrink schedule) and `profileFor()` (which picks one by player count). Mirror `PLAYER_RADIUS` in `client/src/game/constants.ts`. The client reads each match's arena size from the snapshot (`r0`), so the profiles don't need mirroring.

## Known limitations (v2.0)

- **Persistence on Render needs Upstash.** The default file store does not survive a redeploy or free-plan spin-down. The Upstash store was tested only against a local fake of its REST API, not a real Upstash database. A round in progress during a restart is replayed, not resumed.
- **KO credit window:** a player who walks off on their own within 1 second of being dashed still credits the dasher.
- **2nd place in a 1v1** is worth +2 for the loser (it follows the table: 2nd place = +2). If one opponent leaves a duel mid-round, that round is not scored and the session ends.
- **Joining mid-session** isn't possible; new players wait for the next session (the room shows as in progress).
- **Performance and connection work were measured in desktop Chrome** (emulated phones, CPU slowed 4×, no GPU), not on real iPhones or Android phones. Real-device testing is still needed, particularly iPhone Safari (audio resume after backgrounding, canvas performance) and low-end Android.
- **Phone suspension** was emulated in Chrome (hidden page + frozen JS); in that emulation the socket stayed connected. A real phone that drops the socket goes through the reconnect path, which is tested at the socket level and with page refreshes, not on a physical phone.
- **AFK during a round** only clears on real game input; a hidden tab sends only "stop" (zero) vectors, which don't count.
- **Music** is a single generated loop with on/off only (no volume slider). Settings are per device.
