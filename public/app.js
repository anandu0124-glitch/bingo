(() => {
  'use strict';

  // ------------------------------------------------------------ helpers
  const $ = (id) => document.getElementById(id);
  const LETTERS = 'BINGO';
  const colorOf = (n) => `var(--c-${LETTERS[(n - 1) % 5].toLowerCase()})`;
  const store = {
    get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (_) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* ignore */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch (_) { /* ignore */ } },
  };

  // ------------------------------------------------------------ state
  let ws = null;
  let queue = [];
  let S = null; // latest server state
  let lineSets = [];
  let session = store.get('bingo.session'); // {code, token}
  let myMarks = new Set();
  let prevCalledLen = null;
  let endDismissed = false;
  let celebrated = false;
  let leaving = false;
  let reconnectTimer = null;
  let turnEndsAt = 0;
  const prefs = Object.assign({ voice: true, auto: false, name: '' }, store.get('bingo.prefs') || {});

  // ------------------------------------------------------------ networking
  function rawSend(o) { ws.send(JSON.stringify(o)); }

  function send(o) {
    if (ws && ws.readyState === 1) rawSend(o);
    else { queue.push(o); connect(); }
  }

  function connect() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    clearTimeout(reconnectTimer);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}`);
    ws.onopen = () => {
      $('conn').classList.add('hidden');
      const hasJoin = queue.some((m) => m.type === 'join' || m.type === 'create');
      if (session && !hasJoin) rawSend({ type: 'join', code: session.code, token: session.token, name: prefs.name });
      const q = queue; queue = [];
      q.forEach(rawSend);
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      onMessage(msg);
    };
    ws.onclose = () => {
      if (leaving) return;
      if (session) $('conn').classList.remove('hidden');
      reconnectTimer = setTimeout(() => { if (session) connect(); }, 1500);
    };
  }

  function onMessage(msg) {
    switch (msg.type) {
      case 'joined':
        session = { code: msg.code, token: msg.token };
        store.set('bingo.session', session);
        lineSets = msg.lineSets;
        history.replaceState(null, '', `?room=${msg.code}`);
        prevCalledLen = null;
        endDismissed = false;
        celebrated = false;
        $('home').classList.add('hidden');
        $('room').classList.remove('hidden');
        break;
      case 'state':
        onState(msg);
        break;
      case 'event':
        toast(msg.text, msg.kind);
        break;
      case 'error':
        if (msg.fatal || !S) {
          if (session) { session = null; store.del('bingo.session'); }
          goHome(msg.message);
        } else toast(msg.message, 'bad');
        break;
      default:
    }
  }

  function goHome(error) {
    S = null;
    $('room').classList.add('hidden');
    $('home').classList.remove('hidden');
    $('conn').classList.add('hidden');
    $('home-error').textContent = error || '';
    history.replaceState(null, '', location.pathname);
  }

  // ------------------------------------------------------------ toasts / fx
  function toast(text, kind = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = text;
    $('toasts').appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  function confetti() {
    const colors = ['#ff4d6d', '#ffb703', '#3b82f6', '#22c55e', '#f59e0b', '#a78bfa'];
    for (let i = 0; i < 90; i++) {
      const c = document.createElement('div');
      c.className = 'confetti';
      c.style.left = `${Math.random() * 100}vw`;
      c.style.background = colors[i % colors.length];
      c.style.animationDuration = `${2 + Math.random() * 2.5}s`;
      c.style.animationDelay = `${Math.random() * 0.6}s`;
      document.body.appendChild(c);
      setTimeout(() => c.remove(), 5500);
    }
  }

  function speak(n) {
    if (!prefs.voice || !('speechSynthesis' in window)) return;
    try {
      const u = new SpeechSynthesisUtterance(String(n));
      u.rate = 0.9;
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    } catch (_) { /* ignore */ }
  }

  // ------------------------------------------------------------ state handling
  const myTurn = () => !!S && S.phase === 'playing' && !S.claiming && S.currentId === S.youId;

  function onState(st) {
    const prev = S;
    S = st;
    myMarks = new Set(st.you.marks);

    const newCall = prev && prevCalledLen !== null && st.called.length === prevCalledLen + 1 && st.phase === 'playing';
    const lastN = st.called[st.called.length - 1];
    const turnChanged = !prev || prev.currentId !== st.currentId || prev.called.length !== st.called.length;
    prevCalledLen = st.called.length;

    turnEndsAt = st.turnLeft ? Date.now() + st.turnLeft : 0;
    if (st.phase !== 'ended') { endDismissed = false; celebrated = false; }

    if (newCall) speak(lastN);
    if (turnChanged && myTurn() && st.called.length) { try { navigator.vibrate && navigator.vibrate(200); } catch (_) { /* ignore */ } }
    autoDaub();
    render(!!newCall);
  }

  function autoDaub() {
    if (!prefs.auto || !S || S.phase !== 'playing') return;
    const mine = new Set(S.you.cards.flat());
    const nums = S.called.filter((n) => mine.has(n) && !myMarks.has(n));
    if (nums.length) {
      nums.forEach((n) => myMarks.add(n));
      send({ type: 'mark', nums, on: true });
    }
  }

  // ------------------------------------------------------------ cards
  /** Which lines are fully daubed on this card? Returns {count, cells:Set} */
  function cardLines(card, marks) {
    let count = 0;
    const cells = new Set();
    for (const set of lineSets) {
      if (set.every((i) => marks.has(card[i]))) { count++; set.forEach((i) => cells.add(i)); }
    }
    return { count, cells };
  }

  function renderCard(card, { interactive, marks, calledSet, need }) {
    const wrap = document.createElement('div');
    wrap.className = 'card' + (interactive ? '' : ' static');
    if (interactive && myTurn()) wrap.classList.add('pick');
    const grid = document.createElement('div');
    grid.className = 'card-grid';
    const { count, cells } = cardLines(card, marks);
    for (let c = 0; c < 5; c++) {
      const h = document.createElement('span');
      h.className = 'hl' + (count > c ? ' lit' : '');
      h.textContent = LETTERS[c];
      h.style.setProperty('--col', `var(--c-${LETTERS[c].toLowerCase()})`);
      grid.appendChild(h);
    }
    if (need && count >= need) wrap.classList.add('win');
    card.forEach((n, i) => {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'cell';
      cell.textContent = n;
      if (marks.has(n)) cell.classList.add('marked');
      else if (calledSet.has(n)) cell.classList.add('called');
      if (cells.has(i)) cell.classList.add('inwin');
      if (interactive) cell.addEventListener('click', () => onNumberTap(n));
      grid.appendChild(cell);
    });
    wrap.appendChild(grid);
    return wrap;
  }

  /** Tap a number: daub it if it was called, or call it if it's my turn and it's still unused. */
  function onNumberTap(n) {
    if (!S || S.phase !== 'playing') return;
    if (S.called.includes(n)) {
      const on = !myMarks.has(n);
      if (on) myMarks.add(n); else myMarks.delete(n);
      send({ type: 'mark', num: n, on });
      renderCards();
      renderBingoButton();
    } else if (myTurn()) {
      send({ type: 'call', num: n });
    } else {
      toast(S.claiming ? 'Verifying a Bingo…' : `${n} hasn't been called yet`, 'info');
    }
  }

  function renderCards() {
    const calledSet = new Set(S.called);
    const box = $('cards');
    box.innerHTML = '';
    S.you.cards.forEach((card) => box.appendChild(renderCard(card, { interactive: true, marks: myMarks, calledSet, need: S.lines })));
  }

  function hasLocalBingo() {
    return S.you.cards.some((card) => cardLines(card, myMarks).count >= S.lines);
  }

  function renderBingoButton() {
    const btn = $('btn-bingo');
    const iWon = S.winners.some((w) => w.id === S.youId);
    btn.disabled = S.phase !== 'playing' || !S.called.length || iWon;
    btn.classList.toggle('ready', !btn.disabled && hasLocalBingo());
  }

  // ------------------------------------------------------------ rendering
  const goalText = () => `${S.lines} line${S.lines > 1 ? 's' : ''}${S.lines === 5 ? ' (B-I-N-G-O)' : ''}`;

  function renderPlayers(ul, inGame) {
    ul.innerHTML = '';
    for (const p of S.players) {
      const li = document.createElement('li');
      if (!p.connected) li.className = 'off';
      const dot = document.createElement('span'); dot.className = 'dot';
      const nm = document.createElement('span'); nm.className = 'nm';
      const turn = inGame && S.phase === 'playing' && p.id === S.currentId ? '🎯 ' : '';
      nm.textContent = turn + p.name + (p.id === S.youId ? ' (you)' : '');
      li.append(dot, nm);
      if (p.id === S.hostId) { const t = document.createElement('span'); t.className = 'tag host'; t.textContent = 'HOST'; li.appendChild(t); }
      const t = document.createElement('span');
      if (inGame && p.done !== null) {
        t.className = 'tag away' + (p.done >= S.lines - 1 ? ' hot' : '');
        t.textContent = p.done >= S.lines ? 'BINGO' : `${p.done}/${S.lines} lines`;
      } else {
        t.className = 'tag';
        t.textContent = `${p.cards} card${p.cards > 1 ? 's' : ''}`;
      }
      li.appendChild(t);
      ul.appendChild(li);
    }
  }

  function render(newCall) {
    const isHost = S.hostId === S.youId;
    $('room-code').textContent = S.code;
    $('opt-voice').checked = prefs.voice;
    $('opt-auto').checked = prefs.auto;
    const inLobby = S.phase === 'lobby';
    $('lobby').classList.toggle('hidden', !inLobby);
    $('game').classList.toggle('hidden', inLobby);

    if (inLobby) renderLobby(isHost);
    else renderGame(newCall);
    renderEnd(isHost);
  }

  function renderLobby(isHost) {
    $('lobby-code').textContent = S.code;
    $('sel-lines').value = String(S.lines);
    $('sel-lines').disabled = !isHost;
    $('sel-turn').value = String(S.turnTime);
    $('sel-turn').disabled = !isHost;
    $('sel-cards').value = String(S.you.cards.length);
    $('btn-start').classList.toggle('hidden', !isHost);
    $('lobby-note').textContent = isHost ? 'You are the host. Start when everyone has joined.' : 'Waiting for the host to start the game…';
    $('lobby-count').textContent = `(${S.players.length})`;
    renderPlayers($('lobby-players'), false);
    $('lobby-card-s').textContent = S.you.cards.length > 1 ? 's' : '';
    const box = $('lobby-cards');
    box.innerHTML = '';
    S.you.cards.forEach((c) => box.appendChild(renderCard(c, { interactive: false, marks: new Set(), calledSet: new Set(), need: 0 })));
  }

  function renderGame(newCall) {
    $('game-goal').textContent = goalText();
    const mine = myTurn();

    // ball
    const ball = $('ball');
    const last = S.called[S.called.length - 1];
    if (last) {
      ball.className = 'ball';
      ball.style.setProperty('--ball', colorOf(last));
      ball.querySelector('small').textContent = '';
      ball.querySelector('b').textContent = last;
      if (newCall) { void ball.offsetWidth; ball.classList.add('pop'); }
    } else {
      ball.className = 'ball idle';
      ball.querySelector('small').textContent = '';
      ball.querySelector('b').textContent = '–';
    }
    $('last-by').textContent = last ? `${S.lastBy} called ${last}` : 'No numbers yet';

    // recent
    const rec = $('recent');
    rec.innerHTML = '';
    S.called.slice(-7, -1).reverse().forEach((n) => {
      const b = document.createElement('div');
      b.className = 'mini-ball';
      b.style.setProperty('--ball', colorOf(n));
      b.textContent = n;
      rec.appendChild(b);
    });

    // turn banner
    const banner = $('turn-banner');
    const cur = S.players.find((p) => p.id === S.currentId);
    banner.classList.toggle('mine', mine);
    if (S.phase === 'ended') banner.textContent = 'Round finished';
    else if (S.claiming) banner.textContent = '🔔 Bingo called — verifying…';
    else if (mine) banner.textContent = '🎯 Your turn — tap a number to call it!';
    else banner.textContent = `⏳ ${cur ? cur.name : 'Someone'} is choosing a number…`;
    $('call-status').textContent = S.phase === 'playing' && !S.claiming ? `${25 - S.called.length} numbers left · ${S.turnTime}s per turn` : '';

    // call board (1-25)
    const board = $('board');
    board.innerHTML = '';
    board.classList.toggle('pick', mine);
    const calledSet = new Set(S.called);
    for (let n = 1; n <= 25; n++) {
      const d = document.createElement('button');
      d.type = 'button';
      d.className = 'n' + (calledSet.has(n) ? ' on' : '') + (n === last ? ' last' : '');
      d.style.setProperty('--col', colorOf(n));
      d.textContent = n;
      d.addEventListener('click', () => { if (mine && !calledSet.has(n)) send({ type: 'call', num: n }); });
      board.appendChild(d);
    }
    $('called-count').textContent = `(${S.called.length}/25)`;

    renderCards();
    renderBingoButton();
    renderPlayers($('game-players'), true);
  }

  function renderEnd(isHost) {
    const ov = $('end');
    if (S.phase !== 'ended' || endDismissed) { ov.classList.add('hidden'); return; }
    ov.classList.remove('hidden');
    const w = S.winners;
    const iWon = w.some((x) => x.id === S.youId);
    if (!w.length) {
      $('end-title').textContent = 'No winner this round';
      $('end-sub').textContent = 'All 25 numbers were called.';
    } else {
      $('end-title').textContent = iWon ? (w.length > 1 ? "🎉 It's a tie — you won!" : '🎉 BINGO! You won!') : (w.length > 1 ? `It's a tie: ${w.map((x) => x.name).join(' & ')}` : `${w[0].name} wins!`);
      $('end-sub').textContent = `${goalText()} · after ${S.called.length} numbers${w.length > 1 ? ' · prize is split' : ''}`;
    }
    const calledSet = new Set(S.called);
    const box = $('end-cards');
    box.innerHTML = '';
    w.forEach((x) => {
      const col = document.createElement('div');
      const name = document.createElement('div');
      name.textContent = x.name;
      name.style.fontWeight = '700';
      name.style.marginBottom = '6px';
      col.append(name, renderCard(x.card, { interactive: false, marks: calledSet, calledSet, need: 0 }));
      box.appendChild(col);
    });
    $('btn-again').classList.toggle('hidden', !isHost);
    $('end-note').textContent = isHost ? '' : 'Waiting for the host to start a new round…';
    if (iWon && !celebrated) { celebrated = true; confetti(); }
  }

  // ------------------------------------------------------------ UI wiring
  function currentName() {
    const n = $('name').value.trim() || 'Player';
    prefs.name = n; store.set('bingo.prefs', prefs);
    return n;
  }

  $('btn-create').onclick = () => {
    $('home-error').textContent = '';
    leaving = false;
    send({ type: 'create', name: currentName() });
  };
  const doJoin = () => {
    const code = $('code').value.trim().toUpperCase();
    if (code.length !== 4) { $('home-error').textContent = 'Enter the 4-letter room code.'; return; }
    $('home-error').textContent = '';
    leaving = false;
    send({ type: 'join', code, name: currentName(), token: session && session.code === code ? session.token : undefined });
  };
  $('btn-join').onclick = doJoin;
  $('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
  $('name').addEventListener('keydown', (e) => { if (e.key === 'Enter') ($('code').value ? doJoin() : $('btn-create').click()); });
  $('code').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/[^a-z]/gi, '').toUpperCase(); });

  $('btn-share').onclick = async () => {
    const url = `${location.origin}/?room=${S.code}`;
    if (navigator.share && /Mobi|Android/i.test(navigator.userAgent)) {
      try { await navigator.share({ title: 'Join my Bingo game', text: `Join my Bingo room ${S.code}`, url }); return; } catch (_) { /* fall through */ }
    }
    try { await navigator.clipboard.writeText(url); toast('Invite link copied!'); }
    catch (_) { prompt('Copy this link:', url); }
  };
  $('btn-leave').onclick = () => {
    if (!confirm('Leave this room?')) return;
    leaving = true;
    send({ type: 'leave' });
    session = null; store.del('bingo.session');
    setTimeout(() => { try { ws.close(); } catch (_) { /* ignore */ } ws = null; }, 100);
    goHome();
  };

  $('opt-voice').onchange = (e) => { prefs.voice = e.target.checked; store.set('bingo.prefs', prefs); if (!prefs.voice && 'speechSynthesis' in window) speechSynthesis.cancel(); };
  $('opt-auto').onchange = (e) => { prefs.auto = e.target.checked; store.set('bingo.prefs', prefs); if (S) { autoDaub(); render(false); } };

  $('sel-lines').onchange = (e) => send({ type: 'settings', lines: parseInt(e.target.value, 10) });
  $('sel-turn').onchange = (e) => send({ type: 'settings', turnTime: parseInt(e.target.value, 10) });
  $('sel-cards').onchange = (e) => send({ type: 'cards', n: parseInt(e.target.value, 10) });
  $('btn-start').onclick = () => send({ type: 'start' });
  $('btn-bingo').onclick = () => send({ type: 'bingo' });
  $('btn-again').onclick = () => send({ type: 'again' });
  $('btn-close-end').onclick = () => { endDismissed = true; $('end').classList.add('hidden'); };

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && session && (!ws || ws.readyState > 1)) connect();
  });

  // turn countdown bar
  setInterval(() => {
    const bar = $('countdown-bar');
    if (!S || !turnEndsAt || S.phase !== 'playing' || S.claiming) { bar.style.width = '0'; return; }
    const total = S.turnTime * 1000;
    const left = Math.max(0, turnEndsAt - Date.now());
    bar.style.width = `${Math.min(100, (left / total) * 100)}%`;
  }, 100);

  // ------------------------------------------------------------ boot
  $('name').value = prefs.name || '';
  const roomParam = (new URLSearchParams(location.search).get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  if (roomParam) $('code').value = roomParam;
  if (session && (!roomParam || roomParam === session.code)) {
    $('conn').classList.remove('hidden');
    connect();
  } else if (session) {
    session = null; store.del('bingo.session');
  }
})();
