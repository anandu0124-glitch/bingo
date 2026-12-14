'use strict';
/**
 * Multiplayer turn-based Bingo (numbers 1-25).
 * - Every player has a 5x5 card containing 1-25 in a random order.
 * - Players take turns: on your turn you call ONE number, everybody daubs it.
 * - First to complete the required number of lines (default 5 = B-I-N-G-O) and shout BINGO wins.
 * The server is authoritative: cards, turns, number validation and claim verification.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_NUMBER = 25;
const MAX_PLAYERS_PER_ROOM = 12;
const MAX_ROOMS = 500;
const MAX_CARDS = 4;
const CLAIM_GRACE_MS = 3000; // window in which simultaneous Bingos count as a tie
const VALID_TURN_TIMES = [15, 30, 60];
const DISCONNECTED_TURN_MS = 5000; // a missing caller gets skipped quickly

// ---------------------------------------------------------------- lines
const rows = [0, 1, 2, 3, 4].map((r) => [0, 1, 2, 3, 4].map((c) => r * 5 + c));
const cols = [0, 1, 2, 3, 4].map((c) => [0, 1, 2, 3, 4].map((r) => r * 5 + c));
const LINE_SETS = [...rows, ...cols, [0, 6, 12, 18, 24], [4, 8, 12, 16, 20]];

// ---------------------------------------------------------------- helpers
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** 25 cells, row-major, containing 1..25 exactly once. */
function makeCard() {
  return shuffle(Array.from({ length: MAX_NUMBER }, (_, i) => i + 1));
}

function cleanName(raw) {
  const s = String(raw || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16);
  return s || 'Player';
}

const ROOM_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function newRoomCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) code += ROOM_LETTERS[crypto.randomInt(ROOM_LETTERS.length)];
    if (!rooms.has(code)) return code;
  }
}

// ---------------------------------------------------------------- game state
const rooms = new Map();

function createRoom() {
  const room = {
    code: newRoomCode(),
    players: new Map(),
    order: [], // turn order (player ids)
    hostId: null,
    phase: 'lobby', // lobby | playing | ended
    lines: 5, // lines needed to win
    turnTime: 30,
    currentId: null, // whose turn it is to call
    turnEndsAt: 0,
    claiming: false,
    called: [],
    calledSet: new Set(),
    lastBy: null,
    winners: [],
    timer: null,
    claimTimer: null,
    emptySince: null,
  };
  rooms.set(room.code, room);
  return room;
}

function addPlayer(room, name, ws) {
  let finalName = name;
  const taken = new Set([...room.players.values()].map((p) => p.name));
  for (let n = 2; taken.has(finalName); n++) finalName = `${name.slice(0, 12)} (${n})`;
  const p = {
    id: crypto.randomBytes(4).toString('hex'),
    token: crypto.randomBytes(16).toString('hex'),
    name: finalName,
    ws,
    connected: true,
    disconnectedAt: 0,
    cardCount: 1,
    cards: [makeCard()],
    marks: new Set(),
    lastBadClaim: 0,
  };
  room.players.set(p.id, p);
  room.order.push(p.id);
  if (!room.hostId) room.hostId = p.id;
  return p;
}

function linesDone(p, card) {
  let n = 0;
  for (const set of LINE_SETS) if (set.every((i) => p.marks.has(card[i]))) n++;
  return n;
}

function bestLines(p) {
  return Math.max(...p.cards.map((c) => linesDone(p, c)));
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room) {
  const base = {
    type: 'state',
    code: room.code,
    phase: room.phase,
    lines: room.lines,
    turnTime: room.turnTime,
    currentId: room.currentId,
    turnLeft: room.turnEndsAt ? Math.max(0, room.turnEndsAt - Date.now()) : 0,
    claiming: room.claiming,
    hostId: room.hostId,
    called: room.called,
    lastBy: room.lastBy,
    winners: room.winners,
    players: room.order.map((id) => {
      const p = room.players.get(id);
      return {
        id: p.id,
        name: p.name,
        connected: p.connected,
        cards: p.cards.length,
        done: room.phase === 'lobby' ? null : Math.min(bestLines(p), room.lines),
      };
    }),
  };
  for (const p of room.players.values()) {
    if (!p.connected) continue;
    send(p.ws, { ...base, youId: p.id, you: { cards: p.cards, marks: [...p.marks] } });
  }
}

function event(room, text, kind = 'info') {
  for (const p of room.players.values()) send(p.ws, { type: 'event', text, kind });
}

function clearTimers(room) {
  clearTimeout(room.timer);
  clearTimeout(room.claimTimer);
  room.timer = room.claimTimer = null;
  room.turnEndsAt = 0;
}

// ---- turns
function beginTurn(room, ms) {
  clearTimeout(room.timer);
  room.timer = null;
  room.turnEndsAt = 0;
  if (room.phase !== 'playing' || room.claiming || !room.currentId) return;
  const wait = ms ?? room.turnTime * 1000;
  room.turnEndsAt = Date.now() + wait;
  room.timer = setTimeout(() => autoCall(room), wait);
}

function advanceTurn(room) {
  const n = room.order.length;
  if (!n) return;
  const start = Math.max(0, room.order.indexOf(room.currentId));
  let next = null;
  for (let k = 1; k <= n; k++) {
    const id = room.order[(start + k) % n];
    if (room.players.get(id).connected) { next = id; break; }
  }
  room.currentId = next || room.order[(start + 1) % n];
  const cur = room.players.get(room.currentId);
  beginTurn(room, cur && !cur.connected ? DISCONNECTED_TURN_MS : undefined);
}

function performCall(room, p, num) {
  room.called.push(num);
  room.calledSet.add(num);
  room.lastBy = p.name;
  p.marks.add(num); // the caller obviously daubs their own pick
  advanceTurn(room);
  broadcast(room);
}

/** Turn timer expired (or caller is gone): pick a random remaining number for them. */
function autoCall(room) {
  if (room.phase !== 'playing' || room.claiming) return;
  const left = [];
  for (let n = 1; n <= MAX_NUMBER; n++) if (!room.calledSet.has(n)) left.push(n);
  if (!left.length) return finishRound(room, []);
  const p = room.players.get(room.currentId);
  if (!p) return advanceTurn(room);
  event(room, `${p.name} ran out of time — a random number was picked`, 'info');
  performCall(room, p, left[crypto.randomInt(left.length)]);
}

function startRound(room) {
  clearTimers(room);
  room.called = [];
  room.calledSet = new Set();
  room.lastBy = null;
  room.winners = [];
  room.claiming = false;
  room.phase = 'playing';
  for (const p of room.players.values()) p.marks = new Set();
  const live = room.order.filter((id) => room.players.get(id).connected);
  room.currentId = live[crypto.randomInt(live.length)] || room.order[0];
  beginTurn(room);
  broadcast(room);
}

function finishRound(room, winners) {
  clearTimers(room);
  room.claiming = false;
  room.phase = 'ended';
  room.winners = winners;
  if (winners.length) event(room, `🎉 ${winners.map((w) => w.name).join(' & ')} won!`, 'win');
  else event(room, 'All 25 numbers were called — no winner.', 'info');
  broadcast(room);
}

function backToLobby(room) {
  clearTimers(room);
  room.phase = 'lobby';
  room.called = [];
  room.calledSet = new Set();
  room.winners = [];
  room.claiming = false;
  room.currentId = null;
  room.lastBy = null;
  for (const p of room.players.values()) {
    p.marks = new Set();
    p.cards = Array.from({ length: p.cardCount }, makeCard);
  }
  broadcast(room);
}

function handleClaim(room, p) {
  if (room.phase !== 'playing') return;
  const cardIdx = p.cards.findIndex((c) => linesDone(p, c) >= room.lines);
  if (cardIdx === -1) {
    const now = Date.now();
    if (now - p.lastBadClaim < 3000) return;
    p.lastBadClaim = now;
    send(p.ws, { type: 'event', text: `Not yet — you need ${room.lines} complete line${room.lines > 1 ? 's' : ''}.`, kind: 'bad' });
    event(room, `${p.name} called a false Bingo 😬`, 'info');
    return;
  }
  if (room.winners.some((w) => w.id === p.id)) return;
  room.winners.push({ id: p.id, name: p.name, card: p.cards[cardIdx] });
  if (!room.claiming) {
    room.claiming = true;
    clearTimeout(room.timer);
    room.turnEndsAt = 0;
    event(room, `🔔 ${p.name} shouts BINGO! Verifying…`, 'claim');
    room.claimTimer = setTimeout(() => finishRound(room, room.winners), CLAIM_GRACE_MS);
  }
  broadcast(room);
}

// ---------------------------------------------------------------- message handling
function handleMessage(ws, msg) {
  const ctx = ws.ctx;
  const joined = (room, p) => send(ws, { type: 'joined', code: room.code, token: p.token, id: p.id, lineSets: LINE_SETS, max: MAX_NUMBER });

  if (msg.type === 'create') {
    if (ctx.room) return;
    if (rooms.size >= MAX_ROOMS) return send(ws, { type: 'error', message: 'Server is full, try again later.' });
    const room = createRoom();
    const p = addPlayer(room, cleanName(msg.name), ws);
    ctx.room = room;
    ctx.player = p;
    joined(room, p);
    return broadcast(room);
  }

  if (msg.type === 'join') {
    if (ctx.room) return;
    const room = rooms.get(String(msg.code || '').toUpperCase().trim());
    if (!room) return send(ws, { type: 'error', message: 'Room not found. Check the code.', fatal: true });
    let p = msg.token && [...room.players.values()].find((x) => x.token === msg.token);
    if (p) {
      if (p.ws && p.ws !== ws) {
        p.ws.ctx = { room: null, player: null };
        try { p.ws.close(); } catch (_) { /* ignore */ }
      }
      p.ws = ws;
      p.connected = true;
    } else {
      if (room.players.size >= MAX_PLAYERS_PER_ROOM) return send(ws, { type: 'error', message: 'Room is full.' });
      p = addPlayer(room, cleanName(msg.name), ws);
      event(room, `${p.name} joined`, 'info');
    }
    room.emptySince = null;
    ctx.room = room;
    ctx.player = p;
    joined(room, p);
    return broadcast(room);
  }

  const { room, player: p } = ctx;
  if (!room || !p) return;
  const isHost = room.hostId === p.id;

  switch (msg.type) {
    case 'cards': {
      if (room.phase !== 'lobby') return;
      const n = Math.max(1, Math.min(MAX_CARDS, parseInt(msg.n, 10) || 1));
      p.cardCount = n;
      p.cards = Array.from({ length: n }, makeCard);
      return broadcast(room);
    }
    case 'settings': {
      if (!isHost) return;
      if (room.phase === 'lobby') {
        const l = parseInt(msg.lines, 10);
        if (l >= 1 && l <= 5) room.lines = l;
      }
      if (VALID_TURN_TIMES.includes(msg.turnTime)) room.turnTime = msg.turnTime;
      return broadcast(room);
    }
    case 'start':
      if (isHost && room.phase === 'lobby') startRound(room);
      return;
    case 'call': {
      if (room.phase !== 'playing' || room.claiming || room.currentId !== p.id) return;
      const n = parseInt(msg.num, 10);
      if (!(n >= 1 && n <= MAX_NUMBER) || room.calledSet.has(n)) return;
      return performCall(room, p, n);
    }
    case 'again':
      if (isHost && room.phase === 'ended') backToLobby(room);
      return;
    case 'mark': {
      if (room.phase === 'lobby') return;
      const nums = Array.isArray(msg.nums) ? msg.nums.slice(0, MAX_NUMBER) : [msg.num];
      for (const raw of nums) {
        const n = parseInt(raw, 10);
        if (!room.calledSet.has(n)) continue; // can only daub numbers that were really called
        if (msg.on === false) p.marks.delete(n);
        else p.marks.add(n);
      }
      return broadcast(room);
    }
    case 'bingo':
      return handleClaim(room, p);
    case 'leave':
      return removePlayer(room, p);
    default:
  }
}

function removePlayer(room, p) {
  const idx = room.order.indexOf(p.id);
  const wasCurrent = room.currentId === p.id;
  room.players.delete(p.id);
  if (idx !== -1) room.order.splice(idx, 1);
  if (p.ws && p.ws.ctx) p.ws.ctx = { room: null, player: null };
  if (room.hostId === p.id) {
    const next = [...room.players.values()].find((x) => x.connected);
    room.hostId = next ? next.id : null;
  }
  if (!room.players.size) {
    clearTimers(room);
    rooms.delete(room.code);
    return;
  }
  if (wasCurrent && room.phase === 'playing') {
    room.currentId = room.order[idx % room.order.length];
    beginTurn(room);
  }
  broadcast(room);
}

// ---------------------------------------------------------------- HTTP (static files)
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent((req.url || '/').split('?')[0]); } catch (_) { res.writeHead(400); return res.end(); }
  if (urlPath === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', (ws) => {
  ws.ctx = { room: null, player: null };
  ws.isAlive = true;
  ws.tokens = 60;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data) => {
    if (--ws.tokens < 0) return ws.close(1008, 'rate limit');
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_) { return; }
    if (!msg || typeof msg.type !== 'string') return;
    try {
      handleMessage(ws, msg);
    } catch (e) {
      console.error('handler error', e);
    }
  });

  ws.on('close', () => {
    const { room, player: p } = ws.ctx || {};
    if (!room || !p || p.ws !== ws) return;
    p.connected = false;
    p.disconnectedAt = Date.now();
    // If the caller vanished mid-turn, don't make everyone wait for the full timer.
    if (room.phase === 'playing' && !room.claiming && room.currentId === p.id
        && room.turnEndsAt - Date.now() > DISCONNECTED_TURN_MS) {
      beginTurn(room, DISCONNECTED_TURN_MS);
    }
    broadcast(room);
  });
});

// Heartbeat (keeps idle connections alive through proxies) + rate-limit refill
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);
setInterval(() => { for (const ws of wss.clients) ws.tokens = 60; }, 5000);

// Housekeeping: host hand-over, drop long-gone players, delete abandoned rooms
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    const host = room.players.get(room.hostId);
    if (host && !host.connected && now - host.disconnectedAt > 20000) {
      const next = [...room.players.values()].find((x) => x.connected);
      if (next) {
        room.hostId = next.id;
        event(room, `${next.name} is now the host`, 'info');
        broadcast(room);
      }
    }
    if (room.phase === 'lobby') {
      for (const p of [...room.players.values()]) {
        if (!p.connected && now - p.disconnectedAt > 60000) removePlayer(room, p);
      }
    }
    if (!rooms.has(room.code)) continue;
    const anyone = [...room.players.values()].some((p) => p.connected);
    if (anyone) room.emptySince = null;
    else if (!room.emptySince) room.emptySince = now;
    else if (now - room.emptySince > 15 * 60 * 1000) {
      clearTimers(room);
      rooms.delete(room.code);
    }
  }
}, 5000);

server.listen(PORT, () => console.log(`Bingo server running on http://localhost:${PORT}`));
