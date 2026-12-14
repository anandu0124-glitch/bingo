# Bingo Night – real-time multiplayer 75-ball bingo

Node.js + WebSockets, no database, no build step.

## Run locally

```bash
npm install
npm start          # http://localhost:3000
```

Open it in two browser tabs (or two devices on the same Wi-Fi: `http://<your-LAN-IP>:3000`).

## Features
- Create a room -> share the 4-letter code or invite link
- Patterns: any line, four corners, X, plus, picture frame, blackout
- Auto-calling (4/6/8/12 s) or manual calling by the host, pause/resume
- 1-4 cards per player, server-verified Bingo claims, ties split the win
- Reconnect after refresh / lost connection, host hand-over, voice announcer, auto-daub

## Deploy free on Render
1. Push this folder to a GitHub repo.
2. https://render.com -> New + -> Web Service -> pick the repo.
3. Runtime: Node · Build: `npm install` · Start: `npm start` · Instance type: Free
   (or use "Blueprint" and Render reads `render.yaml`).
4. Open the `https://<name>.onrender.com` URL - share it with anyone.

Free instances sleep after ~15 min without traffic (first visit then takes ~30-60 s).
Rooms live in memory, so a restart/sleep ends running games.
To keep it awake, ping `https://<name>.onrender.com/healthz` every 10 min with a free monitor (e.g. UptimeRobot).
