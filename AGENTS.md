# Ricochet
Multiplayer browser game "Ricochet": players are balls in a square arena; faster ball shatters slower ball on collision. Authoritative Node.js server with WebSocket, ~20 bots per room to fill it, yellow hazard balls, grey bumper circles that add speed.

## Files
- server.js — the whole game server: physics tick at 30Hz, rooms (max 30 humans each), bot AI, stats saving to GitHub via env vars (GH_TOKEN/GH_REPO/STATS_KEY), HTTP serving of public/ plus /stats and /health endpoints.
- public/index.html — the entire client: canvas renderer, input, sound loading from public/sounds/, HUD, menus. No build step.
- public/sounds/ — audio files, served via /sounds/.
- runtime/ — bundled Node.js runtime and npm (do not touch).
- PLAN.md — task list, source of truth for current work.

## How to run
`npm start` (runs node server.js) → game at http://localhost:3000. Port from env PORT, default 3000. No build step, no install beyond existing node_modules (ws only).

## Conventions
- Keep everything dependency-light: only `ws` is used.
- Keep server.js single-file style; terse, commented code like the existing file.
- Client is a single index.html; vanilla JS only.
- Commit after each completed task with a clear message.
