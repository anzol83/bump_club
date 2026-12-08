# BUMP CLUB

**Ready to get bumped?** A fast, chaotic multiplayer elimination game for 2–8 friends, from 1v1 duels to 8-player free-for-alls. Move around a shrinking arena, dash into each other, knock opponents off the edge and be the last one standing. It's free, there are no accounts, and it runs on phones and desktop.

```
bump-club/
  client/   React + Vite + TypeScript + Tailwind v4 + Canvas  → deploy to Vercel
  server/   Node + Express + Socket.IO + TypeScript            → deploy to Render or Railway
  e2e/      Real-browser multiplayer test (Playwright, Python)
```

---

## How it works

| | |
|---|---|
| **Rooms** | Private 6-character codes (no ambiguous characters) and invite links like `/room/K7P2QX`. 2–8 players per room. The host can start once 2 players are connected. Rooms are kept in memory and deleted automatically when empty for 1 minute or idle for 30 minutes. |
| **Server-authoritative** | Clients send only a movement *direction* and a *dash request*. The server runs physics at 60 Hz and handles collisions, knockback, dash cooldowns, the arena radius, eliminations, the winner and stats. It broadcasts snapshots at 30 Hz (volatile, so a client that falls behind drops old snapshots instead of queuing them). |
| **Smooth clients** | The client buffers snapshots and draws about 90 ms in the past, interpolating between them. Hits and eliminations are delayed by the same amount so effects line up with what you see. Your own dash sound plays instantly. |
| **Modes** | The server picks the mode from the number of players at the start: **2 players → 1v1 duel**, **3–8 players → free-for-all**. A match keeps its mode even if players drop out partway through. |
| **1v1 duel** | Smaller arena (radius 400 vs 560), with players spawning directly opposite and facing each other. Stable until 20 s, then shrinks and closes fully by 88 s, so even a passive duel ends within 60–90 s (an idle test duel ended at ~63 s). Most duels end much sooner by ring-out. |
| **Free-for-all** | 3-second countdown → arena is stable until 30 s → shrinks in stages (warnings and a red target ring) → closes fully by about 125 s. A typical match lasts 90–120 s. |
| **Ties** | If the last players leave the arena on the same tick (e.g. a head-on clash at the edge, or the arena closing), the one closest to the centre wins, so there is always exactly one winner. |
| **Disconnects** | Lobby: your seat is held for 4 s, then you're removed (so a refresh keeps your seat). Match: you're marked offline and eliminated after a 5 s grace period unless you reconnect. If the host leaves, the host role passes to the next player. Refreshing restores your seat using a per-tab session token. |
| **Security** | Every event payload is validated. Names and codes are checked against an allowlist. Per-socket rate limits use token buckets, and sockets that keep flooding are dropped. Host-only actions are enforced on the server. Clients can't set positions, cooldowns, scores or eliminations. CORS is restricted to `CLIENT_URL`. |

**Controls:** WASD or arrow keys to move, Space / Shift / J / K to dash. On touch devices there's a floating joystick and a large **BUMP** button, which also shows the cooldown.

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
npm test                   # server: 82 checks with real Socket.IO clients (~100 s)
```

They cover room creation, solo start being refused, joining with 2, 4 and 8 players, rejecting a 9th player, invalid codes, duplicate names, host-only start and rematch, the countdown, 30 Hz snapshots, keyboard and analog input, dash and cooldown, dash collisions and knockback, no lasting overlap, eliminations, winner detection, results, rematch, disconnect grace periods, seat resume (and forged tokens), host transfer, arena shrinking, two rooms running at the same time, a fought 1v1 (spawns, knockback, ring-out, results, rematch, opponent disconnect), an untouched 1v1 that must end within 60–90 s, and a 3-player match that drops to 2 without ending early.

Real-browser test (44 checks): a desktop 1v1 with rematch, then a 4-player match with 2 desktop and 2 mobile touch players (iPhone portrait, Pixel landscape):

```bash
npm run build --prefix server && PORT=3001 CLIENT_URL=http://localhost:4173 node server/dist/index.js &
cd client && VITE_SERVER_URL=http://localhost:3001 npm run build && npx vite preview --port 4173 &
pip install playwright && python -m playwright install chromium
python e2e/browser_test.py     # screenshots in e2e/shots/
```

(The script expects Chrome at `/usr/bin/google-chrome`. Change `executable_path` or remove it to use Playwright's Chromium.)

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
| client | `VITE_SERVER_URL` | `http://localhost:3001` | `https://<your-server-domain>` |

No secrets are needed. The frontend only knows the public server URL.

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
  services/                socket singleton, room store, synthesised sound effects
```

`server/src/types/protocol.ts` and `client/src/types/protocol.ts` must stay identical. If you change one, copy it to the other.

**Tuning:** everything gameplay-related lives in `server/src/game/constants.ts`, including `DUEL_PROFILE` and `FFA_PROFILE` (arena size, spawn ring, shrink schedule) and `profileFor()` (which picks one by player count). Mirror `PLAYER_RADIUS` in `client/src/game/constants.ts`. The client reads each match's arena size from the snapshot (`r0`), so the profiles don't need mirroring.
