(() => {
  'use strict';

  // ------------------------------------------------------------ helpers
  const $ = (id) => document.getElementById(id);
  const LETTERS = 'BINGO';
  const letterOf = (n) => LETTERS[Math.floor((n - 1) / 15)];
  const colorOf = (n) => `var(--c-${letterOf(n).toLowerCase()})`;
  const store = {
    get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (_) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* ignore */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch (_) { /* ignore */ } },
  };

  // ------------------------------------------------------------ state
  let ws = null;
  let queue = [];
  let S = null; // latest server state
  let patterns = null;
  let session = store.get('bingo.session'); // {code, token}
  let myMarks = new Set();
  let prevCalledLen = null;
  let endDismissed = false;
  let celebrated = false;
  let leaving = false;
  let reconnectTimer = null;
  let nextCallAt = 0;
  let previewStep = 0;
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
        patterns = msg.patterns;
        buildPatternSelect();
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
      const u = new SpeechSynthesisUtterance(`${letterOf(n)}. ${n}`);
      u.rate = 0.85;
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    } catch (_) { /* ignore */ }
  }

  // ------------------------------------------------------------ state handling
  function onState(st) {
    const prev = S;
    S = st;
    myMarks = new Set(st.you.marks);

    const newCall = prev && prevCalledLen !== null && st.called.length === prevCalledLen + 1 && st.phase === 'playing';
    const lastN = st.called[st.called.length - 1];
    prevCalledLen = st.called.length;

    nextCallAt = st.nextCallIn ? Date.now() + st.nextCallIn : 0;
    if (st.phase !== 'ended') { endDismissed = false; celebrated = false; }

    if (newCall) speak(lastN);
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

  // ------------------------------------------------------------ rendering
  function buildPatternSelect() {
    const sel = $('sel-pattern');
    if (sel.options.length) return;
    for (const [id, p] of Object.entries(patterns)) sel.add(new Option(p.name, id));
  }

  function setPreview(el, patternId) {
    const sets = patterns[patternId].sets;
    const set = new Set(sets[previewStep % sets.length]);
    el.innerHTML = '';
    for (let i = 0; i < 25; i++) {
      const c = document.createElement('i');
      if (i === 12) c.className = 'free';
      else if (set.has(i)) c.className = 'on';
      el.appendChild(c);
    }
    el.title = patternId === 'line' ? 'Any row, column or diagonal' : patterns[patternId].name;
  }

  function winningCells(card) {
    const sets = patterns[S.pattern].sets;
    const filled = (i) => i === 12 || myMarks.has(card[i]);
    const hit = sets.find((set) => set.every(filled));
    return hit ? new Set(hit) : null;
  }

  function renderCard(card, { interactive, marks, calledSet, highlight }) {
    const wrap = document.createElement('div');
    wrap.className = 'card' + (interactive ? '' : ' static');
    const grid = document.createElement('div');
    grid.className = 'card-grid';
    for (let c = 0; c < 5; c++) {
      const h = document.createElement('span');
      h.textContent = LETTERS[c];
      h.style.setProperty('--col', `var(--c-${LETTERS[c].toLowerCase()})`);
      grid.appendChild(h);
    }
    grid.querySelectorAll('span').forEach((h) => { h.style.textAlign = 'center'; h.style.fontWeight = '900'; h.style.fontSize = '1.3rem'; h.style.color = h.style.getPropertyValue('--col'); });
    const win = highlight ? winningCells(card) : null;
    if (win) wrap.classList.add('win');
    card.forEach((n, i) => {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'cell';
      if (i === 12) {
        cell.classList.add('free');
        cell.textContent = 'FREE';
      } else {
        cell.textContent = n;
        const marked = marks.has(n);
        if (marked) cell.classList.add('marked');
        else if (calledSet.has(n)) cell.classList.add('called');
        if (win && win.has(i)) cell.classList.add('inwin');
        if (interactive) cell.addEventListener('click', () => toggleMark(n));
      }
      grid.appendChild(cell);
    });
    wrap.appendChild(grid);
    return wrap;
  }

  function toggleMark(n) {
    if (!S || S.phase !== 'playing') return;
    if (!S.called.includes(n)) { toast(`${letterOf(n)}${n} hasn't been called yet`, 'info'); return; }
    const on = !myMarks.has(n);
    if (on) myMarks.add(n); else myMarks.delete(n);
    send({ type: 'mark', num: n, on });
    renderCards();
    renderBingoButton();
  }

  function renderCards() {
    const calledSet = new Set(S.called);
    const box = $('cards');
    box.innerHTML = '';
    S.you.cards.forEach((card) => box.appendChild(renderCard(card, { interactive: true, marks: myMarks, calledSet, highlight: true })));
  }

  function hasLocalBingo() {
    return S.you.cards.some((card) => winningCells(card));
  }

  function renderBingoButton() {
    const btn = $('btn-bingo');
    const iWon = S.winners.some((w) => w.id === S.youId);
    btn.disabled = S.phase !== 'playing' || !S.called.length || iWon;
    btn.classList.toggle('ready', !btn.disabled && hasLocalBingo());
  }

  function renderPlayers(ul, showAway) {
    ul.innerHTML = '';
    for (const p of S.players) {
      const li = document.createElement('li');
      if (!p.connected) li.className = 'off';
      const dot = document.createElement('span'); dot.className = 'dot';
      const nm = document.createElement('span'); nm.className = 'nm';
      nm.textContent = p.name + (p.id === S.youId ? ' (you)' : '');
      li.append(dot, nm);
      if (p.id === S.hostId) { const t = document.createElement('span'); t.className = 'tag host'; t.textContent = 'HOST'; li.appendChild(t); }
      if (showAway && p.away !== null) {
        const t = document.createElement('span');
        t.className = 'tag away' + (p.away <= 1 ? ' hot' : '');
        t.textContent = p.away === 0 ? 'BINGO' : p.away === 1 ? '1 to go!' : `${p.away} to go`;
        li.appendChild(t);
      } else if (!showAway) {
        const t = document.createElement('span'); t.className = 'tag'; t.textContent = `${p.cards} card${p.cards > 1 ? 's' : ''}`; li.appendChild(t);
      }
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
    else renderGame(isHost, newCall);
    renderEnd(isHost);
  }

  function renderLobby(isHost) {
    $('lobby-code').textContent = S.code;
    $('sel-pattern').value = S.pattern;
    $('sel-pattern').disabled = !isHost;
    $('sel-interval').value = String(S.interval);
    $('sel-interval').disabled = !isHost;
    $('sel-cards').value = String(S.you.cards.length);
    setPreview($('lobby-preview'), S.pattern);
    $('btn-start').classList.toggle('hidden', !isHost);
    $('lobby-note').textContent = isHost ? 'You are the host. Start when everyone has joined.' : 'Waiting for the host to start the game…';
    $('lobby-count').textContent = `(${S.players.length})`;
    renderPlayers($('lobby-players'), false);
    $('lobby-card-s').textContent = S.you.cards.length > 1 ? 's' : '';
    const box = $('lobby-cards');
    box.innerHTML = '';
    S.you.cards.forEach((c) => box.appendChild(renderCard(c, { interactive: false, marks: new Set(), calledSet: new Set(), highlight: false })));
  }

  function renderGame(isHost, newCall) {
    $('game-pattern').textContent = patterns[S.pattern].name;
    setPreview($('game-preview'), S.pattern);

    // ball
    const ball = $('ball');
    const last = S.called[S.called.length - 1];
    if (last) {
      ball.className = 'ball';
      ball.style.setProperty('--ball', colorOf(last));
      ball.querySelector('small').textContent = letterOf(last);
      ball.querySelector('b').textContent = last;
      if (newCall) { void ball.offsetWidth; ball.classList.add('pop'); }
    } else {
      ball.className = 'ball idle';
      ball.querySelector('small').textContent = '';
      ball.querySelector('b').textContent = '–';
    }

    // recent
    const rec = $('recent');
    rec.innerHTML = '';
    S.called.slice(-6, -1).reverse().forEach((n) => {
      const b = document.createElement('div');
      b.className = 'mini-ball';
      b.style.setProperty('--ball', colorOf(n));
      b.textContent = `${letterOf(n)}${n}`;
      rec.appendChild(b);
    });

    // status + host controls
    let status = '';
    if (S.phase === 'ended') status = 'Round finished';
    else if (S.claiming) status = '🔔 Bingo called — verifying…';
    else if (S.paused) status = '⏸ Paused by host';
    else if (!S.called.length) status = S.interval ? 'Get ready… first number coming up' : 'Waiting for the host to call the first number';
    else if (!S.interval) status = 'Host calls numbers manually';
    else status = `A new number every ${S.interval}s`;
    $('call-status').textContent = status;

    const showCtl = isHost && S.phase === 'playing';
    $('host-controls').classList.toggle('hidden', !showCtl);
    if (showCtl) {
      $('btn-call').disabled = S.claiming;
      $('btn-pause').classList.toggle('hidden', !S.interval);
      $('btn-pause').textContent = S.paused ? 'Resume' : 'Pause';
      $('sel-speed').value = String(S.interval);
    }

    // board
    const board = $('board');
    board.innerHTML = '';
    const calledSet = new Set(S.called);
    for (let r = 0; r < 5; r++) {
      const l = document.createElement('div');
      l.className = 'lbl'; l.textContent = LETTERS[r];
      l.style.setProperty('--col', `var(--c-${LETTERS[r].toLowerCase()})`);
      board.appendChild(l);
      for (let k = 1; k <= 15; k++) {
        const n = r * 15 + k;
        const d = document.createElement('div');
        d.className = 'n' + (calledSet.has(n) ? ' on' : '') + (n === last ? ' last' : '');
        d.style.setProperty('--col', colorOf(n));
        d.textContent = n;
        board.appendChild(d);
      }
    }
    $('called-count').textContent = `(${S.called.length}/75)`;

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
      $('end-sub').textContent = 'All 75 numbers were called.';
    } else {
      $('end-title').textContent = iWon ? (w.length > 1 ? "🎉 It's a tie — you won!" : '🎉 BINGO! You won!') : (w.length > 1 ? `It's a tie: ${w.map((x) => x.name).join(' & ')}` : `${w[0].name} wins!`);
      $('end-sub').textContent = `${patterns[S.pattern].name} · won on call #${S.called.length}${w.length > 1 ? ' · prize is split' : ''}`;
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
      col.append(name, renderCard(x.card, { interactive: false, marks: calledSet, calledSet, highlight: false }));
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

  $('sel-pattern').onchange = (e) => send({ type: 'settings', pattern: e.target.value });
  $('sel-interval').onchange = (e) => send({ type: 'settings', interval: parseInt(e.target.value, 10) });
  $('sel-speed').onchange = (e) => send({ type: 'settings', interval: parseInt(e.target.value, 10) });
  $('sel-cards').onchange = (e) => send({ type: 'cards', n: parseInt(e.target.value, 10) });
  $('btn-start').onclick = () => send({ type: 'start' });
  $('btn-call').onclick = () => send({ type: 'callNext' });
  $('btn-pause').onclick = () => send({ type: 'pause', on: !S.paused });
  $('btn-bingo').onclick = () => send({ type: 'bingo' });
  $('btn-again').onclick = () => send({ type: 'again' });
  $('btn-close-end').onclick = () => { endDismissed = true; $('end').classList.add('hidden'); };

  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && S && S.phase === 'playing' && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement.tagName)) {
      e.preventDefault();
      $('btn-bingo').click();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && session && (!ws || ws.readyState > 1)) connect();
  });

  // countdown bar + rotating pattern preview
  setInterval(() => {
    const bar = $('countdown-bar');
    if (!S || !nextCallAt || S.phase !== 'playing' || S.paused || S.claiming) { bar.style.width = '0'; return; }
    const total = Math.max(S.interval * 1000, 1);
    const left = Math.max(0, nextCallAt - Date.now());
    bar.style.width = `${Math.min(100, (1 - left / total) * 100)}%`;
  }, 100);
  setInterval(() => {
    previewStep++;
    if (!S || !patterns || S.pattern !== 'line') return;
    setPreview($('lobby-preview'), S.pattern);
    setPreview($('game-preview'), S.pattern);
  }, 1000);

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
