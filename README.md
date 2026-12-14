# Bingo Night – turn-based multiplayer bingo (numbers 1–25)

Node.js + WebSockets, no database, no build step.

## Run locally

```bash
npm install
npm start          # http://localhost:3000
```

Open it in two browser tabs (or two devices on the same Wi-Fi: `http://<your-LAN-IP>:3000`).

## How it plays
- Every card is a 5x5 grid holding the numbers **1-25** in random order.
- Players take **turns**: on your turn you call **one** number (tap it on your card or the call board). A random number is picked for you if the turn timer (15/30/60 s) runs out.
- Everyone daubs the called number (or uses auto-daub). Each completed line (row, column, diagonal) lights a letter of B-I-N-G-O.
- First to complete the chosen number of lines (1-5, default 5) and press **BINGO!** wins. The server verifies claims; simultaneous claims tie.
- Rooms with a 4-letter code / invite link, 1-4 cards per player, reconnect after refresh, host hand-over, voice announcer.

## Deploy free on Render
1. Push this folder to a GitHub repo.
2. https://render.com -> New + -> Web Service -> pick the repo.
3. Runtime: Node · Build: `npm install` · Start: `npm start` · Instance type: Free
   (or use "Blueprint" and Render reads `render.yaml`).
4. Open the `https://<name>.onrender.com` URL - share it with anyone.

Free instances sleep after ~15 min without traffic (first visit then takes ~30-60 s).
Rooms live in memory, so a restart/sleep ends running games.
To keep it awake, ping `https://<name>.onrender.com/healthz` every 10 min with a free monitor (e.g. UptimeRobot).
