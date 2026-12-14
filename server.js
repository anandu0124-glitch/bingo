'use strict';
/**
 * Multiplayer 75-ball Bingo server.
 * - Serves the static client from ./public
 * - Runs all game logic over WebSockets (server is authoritative: cards, draws, verification)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_PLAYERS_PER_ROOM = 40;
const MAX_ROOMS = 500;
const MAX_CARDS = 4;
const CLAIM_GRACE_MS = 3000; // window in which simultaneous Bingos count as a tie
const VALID_INTERVALS = [0, 4, 6, 8, 12]; // 0 = host calls manually

// ---------------------------------------------------------------- patterns
const rows = [0, 1, 2, 3, 4].map((r) => [0, 1, 2, 3, 4].map((c) => r * 5 + c));
const cols = [0, 1, 2, 3, 4].map((c) => [0, 1, 2, 3, 4].map((r) => r * 5 + c));
const diag1 = [0, 6, 12, 18, 24];
const diag2 = [4, 8, 12, 16, 20];
const all25 = [...Array(25).keys()];

const PATTERNS = {
  line: { name: 'Any line', sets: [...rows, ...cols, diag1, diag2] },
  corners: { name: 'Four corners', sets: [[0, 4, 20, 24]] },
  x: { name: 'X', sets: [[...new Set([...diag1, ...diag2])]] },
  plus: { name: 'Plus (+)', sets: [[2, 7, 12, 17, 22, 10, 11, 13, 14]] },
  frame: { name: 'Picture frame', sets: [all25.filter((i) => i < 5 || i > 19 || i % 5 === 0 || i % 5 === 4)] },
  blackout: { name: 'Blackout (full card)', sets: [all25] },
};

// ---------------------------------------------------------------- helpers
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** 25 numbers, row-major. Index 12 is the FREE space (0). */
function makeCard() {
  const columns = [0, 1, 2, 3, 4].map((c) => {
    const pool = Array.from({ length: 15 }, (_, i) => c * 15 + i + 1);
    return shuffle(pool).slice(0, 5);
  });
  const card = [];
  for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) card.push(r === 2 && c === 2 ? 0 : columns[c][r]);
  return card;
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
    hostId: null,
    phase: 'lobby', // lobby | playing | ended
    pattern: 'line',
    interval: 8,
    paused: false,
    claiming: false,
    bag: [],
    called: [],
    calledSet: new Set(),
    winners: [],
    timer: null,
    claimTimer: null,
    nextCallAt: 0,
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
  if (!room.hostId) room.hostId = p.id;
  return p;
}

function isFilled(p, card, i) {
  return i === 12 || p.marks.has(card[i]);
}

function playerHasBingo(room, p) {
  const sets = PATTERNS[room.pattern].sets;
  return p.cards.findIndex((card) => sets.some((set) => set.every((i) => isFilled(p, card, i)))) ;
}

/** Fewest squares still needed on any of the player's cards. */
function squaresAway(room, p) {
  const sets = PATTERNS[room.pattern].sets;
  let best = 25;
  for (const card of p.cards) {
    for (const set of sets) {
      let missing = 0;
      for (const i of set) if (!isFilled(p, card, i)) missing++;
      if (missing < best) best = missing;
    }
  }
  return best;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room) {
  const base = {
    type: 'state',
    code: room.code,
    phase: room.phase,
    pattern: room.pattern,
    interval: room.interval,
    paused: room.paused,
    claiming: room.claiming,
    hostId: room.hostId,
    called: room.called,
    winners: room.winners,
    nextCallIn: room.nextCallAt ? Math.max(0, room.nextCallAt - Date.now()) : 0,
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      cards: p.cards.length,
      away: room.phase === 'lobby' ? null : squaresAway(room, p),
    })),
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
  room.nextCallAt = 0;
}

function schedule(room, delayMs) {
  clearTimeout(room.timer);
  room.timer = null;
  room.nextCallAt = 0;
  if (room.phase !== 'playing' || room.paused || room.claiming || !room.interval) return;
  const wait = delayMs ?? room.interval * 1000;
  room.nextCallAt = Date.now() + wait;
  room.timer = setTimeout(() => callNext(room), wait);
}

function callNext(room) {
  if (room.phase !== 'playing' || room.claiming) return;
  const n = room.bag.pop();
  if (!n) {
    finishRound(room, []);
    return;
  }
  room.called.push(n);
  room.calledSet.add(n);
  schedule(room);
  broadcast(room);
}

function startRound(room) {
  clearTimers(room);
  room.bag = shuffle(Array.from({ length: 75 }, (_, i) => i + 1));
  room.called = [];
  room.calledSet = new Set();
  room.winners = [];
  room.paused = false;
  room.claiming = false;
  room.phase = 'playing';
  for (const p of room.players.values()) p.marks = new Set();
  schedule(room, 3000);
  broadcast(room);
}

function finishRound(room, winners) {
  clearTimers(room);
  room.claiming = false;
  room.phase = 'ended';
  room.winners = winners;
  if (winners.length) event(room, `🎉 ${winners.map((w) => w.name).join(' & ')} won!`, 'win');
  else event(room, 'All 75 numbers were called — no winner.', 'info');
  broadcast(room);
}

function backToLobby(room) {
  clearTimers(room);
  room.phase = 'lobby';
  room.called = [];
  room.calledSet = new Set();
  room.winners = [];
  room.claiming = false;
  room.paused = false;
  for (const p of room.players.values()) {
    p.marks = new Set();
    p.cards = Array.from({ length: p.cardCount }, makeCard);
  }
  broadcast(room);
}

function handleClaim(room, p) {
  if (room.phase !== 'playing') return;
  const cardIdx = playerHasBingo(room, p);
  if (cardIdx === -1) {
    const now = Date.now();
    if (now - p.lastBadClaim < 3000) return;
    p.lastBadClaim = now;
    send(p.ws, { type: 'event', text: 'Not a valid Bingo yet — keep daubing!', kind: 'bad' });
    event(room, `${p.name} called a false Bingo 😬`, 'info');
    return;
  }
  if (room.winners.some((w) => w.id === p.id)) return;
  room.winners.push({ id: p.id, name: p.name, card: p.cards[cardIdx] });
  if (!room.claiming) {
    room.claiming = true;
    clearTimeout(room.timer);
    room.nextCallAt = 0;
    event(room, `🔔 ${p.name} shouts BINGO! Verifying…`, 'claim');
    room.claimTimer = setTimeout(() => finishRound(room, room.winners), CLAIM_GRACE_MS);
  }
  broadcast(room);
}

// ---------------------------------------------------------------- message handling
function handleMessage(ws, msg) {
  const ctx = ws.ctx;

  if (msg.type === 'create') {
    if (ctx.room) return;
    if (rooms.size >= MAX_ROOMS) return send(ws, { type: 'error', message: 'Server is full, try again later.' });
    const room = createRoom();
    const p = addPlayer(room, cleanName(msg.name), ws);
    ctx.room = room;
    ctx.player = p;
    send(ws, { type: 'joined', code: room.code, token: p.token, id: p.id, patterns: PATTERNS });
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
    send(ws, { type: 'joined', code: room.code, token: p.token, id: p.id, patterns: PATTERNS });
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
      if (room.phase === 'lobby' && PATTERNS[msg.pattern]) room.pattern = msg.pattern;
      if (VALID_INTERVALS.includes(msg.interval)) {
        room.interval = msg.interval;
        if (room.phase === 'playing') schedule(room);
      }
      return broadcast(room);
    }
    case 'start':
      if (isHost && room.phase === 'lobby') startRound(room);
      return;
    case 'callNext':
      if (isHost && room.phase === 'playing' && !room.claiming) callNext(room);
      return;
    case 'pause':
      if (isHost && room.phase === 'playing' && room.interval) {
        room.paused = !!msg.on;
        schedule(room);
        broadcast(room);
      }
      return;
    case 'again':
      if (isHost && room.phase === 'ended') backToLobby(room);
      return;
    case 'mark': {
      if (room.phase === 'lobby') return;
      const nums = Array.isArray(msg.nums) ? msg.nums.slice(0, 75) : [msg.num];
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
  room.players.delete(p.id);
  if (p.ws && p.ws.ctx) p.ws.ctx = { room: null, player: null };
  if (room.hostId === p.id) {
    const next = [...room.players.values()].find((x) => x.connected);
    room.hostId = next ? next.id : null;
  }
  if (!room.players.size) {
    clearTimers(room);
    rooms.delete(room.code);
  } else {
    broadcast(room);
  }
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
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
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
    broadcast(room);
  });
});

// Heartbeat + rate-limit refill (also keeps idle connections alive through proxies)
setInterval(() => {
  for (const ws of wss.clients) {
    ws.tokens = 60;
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
