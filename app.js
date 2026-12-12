// Sixty: the browser side. The server owns the clock, the questions and the judging;
// this file only shows what it is given and sends what the player types.
(() => {
  'use strict';

  const CODE_RE = /^[A-HJ-NP-Z]{4}$/;
  const DIFFS = { easy: ['Easy', 'Small numbers'], medium: ['Medium', 'Two digits'], hard: ['Hard', 'Three digits'] };
  // operation: [symbol, short name, full name]
  const OPS = { mixed: ['', 'Mixed', 'Mixed'], add: ['+', 'Plus', 'Addition'], sub: ['−', 'Minus', 'Subtraction'], mul: ['×', 'Times', 'Multiplication'], div: ['÷', 'Divide', 'Division'] };
  // what each setting asks, in words (mirrors SPEC in api/_game.js)
  const RANGE = {
    mixed: { easy: 'All four operations, small numbers', medium: 'All four plus squares, mostly two digits', hard: 'All four plus squares, bigger numbers' },
    add: { easy: '2–20 + 2–20', medium: '10–99 + 10–99', hard: '100–999 + 100–999' },
    sub: { easy: '5–20 minus up to 20, never below zero', medium: '20–99 minus 10–99, never below zero', hard: '100–999 minus 10–999, never below zero' },
    mul: { easy: '2–9 × 2–9', medium: '2–12 × 11–25', hard: '11–99 × 11–99' },
    div: { easy: 'Divide by 2–9, answers 2–9', medium: 'Divide by 2–12, answers 11–25', hard: 'Divide by 11–30, answers 11–99' },
  };
  const opOf = (r) => (r && OPS[r.op] ? r.op : 'mixed');
  const settings = (r) => `${OPS[opOf(r)][2]} · ${DIFFS[r.diff] ? DIFFS[r.diff][0] : 'Medium'}`;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ls = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
  };
  const icons = () => window.lucide && window.lucide.createIcons();
  const ordinal = (n) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 >> 3) ^ 1 && n % 10 < 4 ? n % 10 : 0]}`;
  const hue = (id) => parseInt(id.slice(0, 4), 16) % 360;
  const avatar = (p) => `<span class="avatar" style="--c:hsl(${hue(p.id)} 52% 70%)" aria-hidden="true">${esc([...p.name][0] || '?').toUpperCase()}</span>`;

  const view = $('#view');
  const top = $('#top');
  const say = (t) => { $('#live').textContent = t; };
  let toastTimer;
  function toast(t) {
    const el = $('#toast');
    el.textContent = t;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 3500);
  }

  // ---- state ---------------------------------------------------------------------------------
  const fresh = () => ({ q: null, typed: '', busy: false, score: 0, correct: 0, wrong: 0, flash: '', sawCountdown: false, asked: false, lastSecond: null });
  const S = { code: null, seat: null, room: null, name: ls.get('sixty.name') || '', diff: 'medium', op: ls.get('sixty.op') || 'mixed', game: fresh(), offset: 0, rtt: Infinity, view: null, poll: null, raf: 0 };
  const serverNow = () => Date.now() + S.offset;

  // ---- talking to the server -----------------------------------------------------------------
  async function api(method, body, query = '') {
    const t0 = Date.now();
    const res = await fetch(`/api/room${query}`, {
      method, cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...(S.seat ? { 'X-Seat': S.seat } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t1 = Date.now();
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Try again.'), { status: res.status });
    const now = data.now ?? (data.state && data.state.now);
    if (now) { // keep the offset from the quickest round trip: that is the one where the clocks are closest
      const rtt = t1 - t0;
      if (rtt <= S.rtt) { S.rtt = rtt; S.offset = now - (t0 + t1) / 2; } else S.rtt += 3;
    }
    return data;
  }

  // ---- routing -------------------------------------------------------------------------------
  const phase = () => {
    const r = S.room;
    if (!r || !r.startAt) return 'lobby';
    const t = serverNow();
    return t < r.startAt ? 'countdown' : t < r.endAt ? 'play' : r.status === 'final' ? 'final' : 'tally';
  };

  function go(name, render) {
    if (S.view !== name) { S.view = name; render(); view.querySelector('h1')?.focus?.({ preventScroll: true }); icons(); }
  }

  function route() {
    if (!S.code) return;
    const p = phase();
    if (S.room && S.seat && !S.room.you) return kicked();
    if (p === 'lobby') go('lobby', renderLobby);
    else if (p === 'countdown') go('countdown', renderCountdown);
    else if (p === 'play') go('play', renderPlay);
    else go('results', renderResults);
    if (S.view === 'lobby') updateLobby();
    if (S.view === 'results') updateResults();
    renderTop();
  }

  function renderTop() {
    if (!S.code) { top.innerHTML = ''; return; }
    top.innerHTML = `<span class="num rounded-full border border-line px-3 py-1 text-xs tracking-[.18em] text-mute" title="Room code">${S.code}</span>
      <button class="btn btn-quiet" id="leave" type="button">Leave</button>`;
    $('#leave').onclick = leave;
  }

  // ---- polling -------------------------------------------------------------------------------
  function interval() {
    const n = S.room ? S.room.players.length : 1;
    const base = S.view === 'results' ? 3000 : S.view === 'play' ? 2000 + n * 25 : 1500 + n * 20;
    return Math.min(base, 5000) * (document.hidden ? 2 : 1);
  }

  async function poll() {
    clearTimeout(S.poll);
    const code = S.code;
    if (!code) return;
    try {
      const g = S.game;
      const ask = phase() === 'play' && S.room && S.room.you && !g.q && !g.busy;
      const q = ask ? `&q=${g.sawCountdown && !g.asked ? 'first' : 'resume'}` : '';
      const { state } = await api('GET', null, `?code=${code}${q}`);
      if (code !== S.code) return;
      if (ask) g.asked = true;
      apply(state);
    } catch (e) {
      if (e.status === 404) return gone('That room has expired.');
    }
    if (code !== S.code) return;
    let wait = interval();
    const r = S.room;
    if (r && r.startAt && r.status === 'countdown') wait = Math.min(wait, Math.max(40, r.startAt - serverNow() + 30)); // ask for question 1 the moment it opens
    if (r && r.status === 'tally') wait = 700;
    S.poll = setTimeout(poll, wait);
  }

  function apply(state) {
    const had = S.room;
    S.room = state;
    if (state.token) S.token = state.token;
    if (state.question && !S.game.q && !S.game.busy) {
      S.game.q = state.question;
      const mine = (state.board || []).find((b) => b.id === state.you); // after a refresh, pick the score up from the server
      if (mine && !S.game.correct && !S.game.wrong) S.game.score = mine.score;
    }
    if (state.diff) S.diff = state.diff;
    if (!had || had.status !== state.status || had.players.length !== state.players.length || had.host !== state.host || had.next !== state.next) say(statusLine());
    route();
    if (S.view === 'play') paintPlay();
  }

  const statusLine = () => {
    const r = S.room;
    if (r.status === 'lobby') return `${r.players.length} in the room`;
    if (r.status === 'countdown') return 'Get ready';
    if (r.status === 'play') return 'Go';
    return 'Time is up';
  };

  function startPolling() { clearTimeout(S.poll); S.poll = setTimeout(poll, 0); cancelAnimationFrame(S.raf); S.raf = requestAnimationFrame(frame); }

  // ---- entering and leaving ------------------------------------------------------------------
  function setUrl(code) { history.replaceState(null, '', code ? `?room=${code}` : location.pathname); }

  function reset() {
    clearTimeout(S.poll);
    cancelAnimationFrame(S.raf);
    Object.assign(S, { code: null, seat: null, room: null, token: null, game: fresh(), view: null });
  }

  async function enter(code, seat) {
    reset();
    S.code = code;
    S.seat = seat || ls.get(`sixty.seat.${code}`);
    try {
      const { state } = await api('GET', null, `?code=${code}`);
      S.room = state;
      if (state.diff) S.diff = state.diff;
      if (!state.you) { S.seat = null; ls.del(`sixty.seat.${code}`); return invite(state); }
      setUrl(code);
      if (state.status === 'countdown') S.game.sawCountdown = true;
      startPolling();
      apply(state);
    } catch (e) { reset(); setUrl(null); home(e.message); }
  }

  async function join(code, name) {
    S.name = name; ls.set('sixty.name', name);
    S.seat = null;
    const { seat, state } = await api('POST', { action: 'join', code, name });
    ls.set(`sixty.seat.${code}`, seat);
    return enter(code, seat).then(() => state);
  }

  async function leave() {
    const code = S.code;
    try { await api('POST', { action: 'leave', code }); } catch { /* going anyway */ }
    ls.del(`sixty.seat.${code}`);
    reset(); setUrl(null); home();
  }

  function gone(msg) { const code = S.code; ls.del(`sixty.seat.${code}`); reset(); setUrl(null); home(msg); }
  function kicked() { gone('You are no longer in that room.'); }

  // ---- screens -------------------------------------------------------------------------------
  function home(note) {
    S.view = 'home';
    top.innerHTML = '';
    const url = new URLSearchParams(location.search).get('room');
    view.innerHTML = `
      <section class="mx-auto grid max-w-[1000px] gap-10 pt-4 lg:grid-cols-[1.1fr_1fr] lg:items-center lg:gap-16 lg:pt-14">
        <div class="rise">
          <p class="eyebrow">Mental maths · 60 seconds</p>
          <h1 tabindex="-1" class="mt-4 text-[clamp(2.6rem,7vw,4.6rem)] font-semibold leading-[1.02]">Sixty seconds.<br><span class="text-accent">Same sums.</span> Who's quickest?</h1>
          <p class="sub mt-5 max-w-[34rem] text-[1.05rem]">Make a room, send the link, and everyone races through the same questions at the same moment, on their own phone or laptop. Up to 100 friends, no accounts.</p>
          <p class="mt-6 flex flex-wrap gap-x-5 gap-y-1 text-sm text-mute"><span><b class="num text-bone">+1</b> correct</span><span><b class="num text-bone">−1</b> wrong</span><span><b class="num text-bone">0</b> skip</span></p>
        </div>
        <div class="rise card p-5 sm:p-7" style="--i:2">
          <form id="make" class="grid gap-4" novalidate>
            <label class="grid gap-1.5 text-sm text-mute">Your name
              <input id="name" class="field" maxlength="16" autocomplete="nickname" placeholder="e.g. Mia" value="${esc(S.name)}">
            </label>
            <div class="grid gap-1.5 text-sm text-mute" role="group" aria-label="Operation">Operation
              <div class="seg seg-5">${Object.entries(OPS).map(([k, [sym, short, full]]) => `<button type="button" data-op="${k}" aria-pressed="${k === S.op}" aria-label="${full}"><span class="sym" aria-hidden="true">${sym || '<i data-lucide="shuffle"></i>'}</span><small aria-hidden="true">${short}</small></button>`).join('')}</div>
            </div>
            <div class="grid gap-1.5 text-sm text-mute" role="group" aria-label="Difficulty">Difficulty
              <div class="seg">${Object.entries(DIFFS).map(([k, [t, d]]) => `<button type="button" data-diff="${k}" aria-pressed="${k === S.diff}"><span class="text-[.9rem]">${t}</span><small>${d}</small></button>`).join('')}</div>
            </div>
            <p id="range" class="-mt-1 text-xs text-dim" aria-live="polite"></p>
            <p id="err" class="min-h-[1.25rem] text-sm text-[color:var(--bad)]" role="alert">${esc(note || '')}</p>
            <button class="btn btn-primary w-full" type="submit">Create a room <i data-lucide="arrow-right" class="go"></i></button>
          </form>
          <div class="my-5 flex items-center gap-3 text-xs text-dim"><span class="h-px flex-1 bg-line"></span>or join with a code<span class="h-px flex-1 bg-line"></span></div>
          <form id="have" class="flex gap-2" novalidate>
            <input id="code" class="field code-field" maxlength="4" inputmode="text" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="ABCD" aria-label="Room code" value="${esc(url && CODE_RE.test(url.toUpperCase()) ? url.toUpperCase() : '')}">
            <button class="btn" type="submit">Join</button>
          </form>
        </div>
      </section>`;
    const err = (m) => { $('#err').textContent = m; };
    if (!OPS[S.op]) S.op = 'mixed';
    const range = () => { $('#range').textContent = RANGE[S.op][S.diff]; };
    range();
    view.querySelectorAll('[data-diff]').forEach((b) => b.addEventListener('click', () => {
      S.diff = b.dataset.diff;
      view.querySelectorAll('[data-diff]').forEach((x) => x.setAttribute('aria-pressed', x === b));
      range();
    }));
    view.querySelectorAll('[data-op]').forEach((b) => b.addEventListener('click', () => {
      S.op = b.dataset.op; ls.set('sixty.op', S.op);
      view.querySelectorAll('[data-op]').forEach((x) => x.setAttribute('aria-pressed', x === b));
      range();
    }));
    $('#make').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('#name').value.trim();
      if (!name) { err('Add a name first.'); return $('#name').focus(); }
      const btn = $('#make button[type=submit]'); btn.disabled = true;
      try {
        S.name = name; ls.set('sixty.name', name); S.seat = null;
        const { seat, state } = await api('POST', { action: 'create', name, diff: S.diff, op: S.op });
        ls.set(`sixty.seat.${state.code}`, seat);
        await enter(state.code, seat);
      } catch (x) { err(x.message); btn.disabled = false; }
    });
    $('#have').addEventListener('submit', (e) => {
      e.preventDefault();
      const code = $('#code').value.trim().toUpperCase();
      if (!CODE_RE.test(code)) return err('Room codes are four letters.');
      if ($('#name').value.trim()) { S.name = $('#name').value.trim(); ls.set('sixty.name', S.name); }
      enter(code);
    });
    icons();
  }

  // someone arrives with an invite link (or a code) and has no seat yet
  function invite(state) {
    S.view = 'invite';
    top.innerHTML = '';
    const open = state.status === 'lobby';
    const full = state.players.length >= state.max;
    view.innerHTML = `
      <section class="mx-auto max-w-[460px] pt-6 sm:pt-14">
        <div class="rise card p-6 sm:p-8">
          <p class="eyebrow">You're invited</p>
          <h1 tabindex="-1" class="mt-2 text-3xl font-semibold">Room <span class="num text-accent">${state.code}</span></h1>
          <p class="sub mt-2 text-sm">${open ? `${state.players.length} waiting · ${settings(state)} · 60 seconds` : 'This game has already started. Late joiners cannot be added, because everyone has to start together.'}</p>
          ${open && !full ? `<form id="j" class="mt-6 grid gap-4" novalidate>
              <label class="grid gap-1.5 text-sm text-mute">Your name
                <input id="name" class="field" maxlength="16" autocomplete="nickname" placeholder="e.g. Mia" value="${esc(S.name)}">
              </label>
              <p id="err" class="min-h-[1.25rem] text-sm text-[color:var(--bad)]" role="alert"></p>
              <button class="btn btn-primary w-full" type="submit">Join the room <i data-lucide="arrow-right" class="go"></i></button>
            </form>` : `<p class="mt-4 text-sm text-[color:var(--bad)]">${full ? 'This room is full.' : ''}</p>`}
          <a class="btn mt-3 w-full" href="./" id="own">Start your own room</a>
        </div>
      </section>`;
    $('#own').addEventListener('click', (e) => { e.preventDefault(); reset(); setUrl(null); home(); });
    const form = $('#j');
    if (form) {
      $('#name').focus();
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = $('#name').value.trim();
        if (!name) { $('#err').textContent = 'Add a name first.'; return; }
        const btn = $('button[type=submit]', form); btn.disabled = true;
        try { await join(state.code, name); } catch (x) { $('#err').textContent = x.message; btn.disabled = false; if (x.status === 409) enter(state.code); }
      });
    }
    icons();
  }

  const inviteLink = () => `${location.origin}${location.pathname}?room=${S.code}`;
  async function copy(text, done) {
    try { await navigator.clipboard.writeText(text); toast(done); } catch { window.prompt('Copy this link', text); }
  }

  function renderLobby() {
    view.innerHTML = `
      <section class="mx-auto grid max-w-[900px] gap-6">
        <div class="rise card p-6 text-center sm:p-9">
          <p class="eyebrow">Room code</p>
          <h1 tabindex="-1" class="code mt-2 text-accent" aria-label="Room code ${S.code.split('').join(' ')}">${S.code}</h1>
          <div class="mx-auto mt-6 flex max-w-[30rem] gap-2">
            <input id="link" class="field text-sm text-mute" readonly value="${esc(inviteLink())}" aria-label="Invite link" onfocus="this.select()">
            <button class="btn" id="copy" type="button"><i data-lucide="copy"></i>Copy</button>
            ${navigator.share ? '<button class="icon-btn" id="share" type="button" aria-label="Share invite"><i data-lucide="share-2"></i></button>' : ''}
          </div>
          <p class="sub mt-4 text-sm"><span id="diff"></span> · 60 seconds · same questions for everyone · <b class="num text-bone">+1</b> correct, <b class="num text-bone">−1</b> wrong, skip is free</p>
        </div>
        <div class="rise card p-6 sm:p-7" style="--i:2">
          <div class="flex items-center justify-between gap-3"><h2 class="text-lg font-semibold" id="count"></h2><span class="text-xs text-dim">Up to 100</span></div>
          <ul id="roster" class="mt-4 flex flex-wrap gap-2" aria-label="Players"></ul>
        </div>
        <div class="rise flex flex-col items-center gap-3" style="--i:3">
          <button class="btn btn-primary min-w-[14rem]" id="start" type="button">Start the round <i data-lucide="play" class="go"></i></button>
          <p class="sub text-sm" id="hint"></p>
        </div>
      </section>`;
    $('#copy').onclick = () => copy(inviteLink(), 'Invite link copied');
    const sh = $('#share');
    if (sh) sh.onclick = () => navigator.share({ title: 'Sixty', text: `Race me at mental maths. Room ${S.code}`, url: inviteLink() }).catch(() => {});
    $('#start').onclick = async () => {
      $('#start').disabled = true;
      try { const { state } = await api('POST', { action: 'start', code: S.code }); apply(state); } catch (x) { toast(x.message); $('#start').disabled = false; }
    };
  }

  function updateLobby() {
    const r = S.room;
    const host = r.host === r.you;
    $('#diff').textContent = settings(r);
    $('#count').textContent = `${r.players.length} in the room`;
    const sig = r.players.map((p) => p.id + p.name).join() + host;
    const ul = $('#roster');
    if (ul.dataset.sig !== sig) {
      ul.dataset.sig = sig;
      ul.innerHTML = r.players.map((p) => `<li class="chip">${avatar(p)}<span>${esc(p.name)}${p.id === r.you ? ' <span class="text-dim">(you)</span>' : ''}</span>${p.id === r.host ? '<span class="tag">Host</span>' : host ? `<button type="button" data-kick="${p.id}" aria-label="Remove ${esc(p.name)}"><i data-lucide="x"></i></button>` : ''}</li>`).join('');
      ul.querySelectorAll('[data-kick]').forEach((b) => b.addEventListener('click', () => api('POST', { action: 'kick', code: S.code, player: b.dataset.kick }).then(({ state }) => apply(state)).catch((x) => toast(x.message))));
      icons();
    }
    $('#start').hidden = !host;
    const hostName = (r.players.find((p) => p.id === r.host) || {}).name || 'the host';
    $('#hint').textContent = host ? (r.players.length > 1 ? 'Everyone starts together after a 4-second countdown.' : 'Share the link first, or start alone to practise.') : `Waiting for ${hostName} to start…`;
  }

  function renderCountdown() {
    S.game.sawCountdown = true;
    view.innerHTML = `
      <section class="mx-auto grid max-w-[560px] place-items-center pt-6 text-center sm:pt-14">
        <p class="eyebrow">Get ready</p>
        <h1 tabindex="-1" class="sr-only">Starting</h1>
        <div id="cd" class="go-count num text-accent" aria-hidden="true">4</div>
        <p class="sub mt-2">Type the answer, press <kbd class="num rounded border border-line2 px-1.5">Enter</kbd> to lock it in. Skipping costs nothing.</p>
      </section>`;
  }

  const PAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', 'go'];
  function renderPlay() {
    view.innerHTML = `
      <section class="mx-auto grid max-w-[1040px] gap-6 lg:grid-cols-[minmax(0,1fr)_300px] lg:gap-10">
        <div class="mx-auto flex w-full max-w-[520px] flex-col gap-3">
          <h1 tabindex="-1" class="sr-only">Round in progress</h1>
          <div class="flex items-end justify-between gap-2">
            <div><span id="t" class="num text-[2.6rem] font-medium leading-none">60</span><span class="sub ml-1 text-sm">s</span></div>
            <button class="btn btn-quiet mb-1" type="button" id="skip" aria-label="Skip this question (S)">Skip <span class="num text-dim">S</span></button>
            <div class="text-right"><span id="me" class="num text-[2.6rem] font-medium leading-none text-accent">0</span><span id="fb" class="num ml-2 inline-block w-8 text-left text-sm"></span></div>
          </div>
          <div class="bar" id="bar" role="progressbar" aria-label="Time left" aria-valuemin="0" aria-valuemax="60"><i></i></div>
          <p id="strip" class="text-xs text-mute lg:hidden"></p>
          <div class="card grid min-h-[clamp(5rem,17dvh,12rem)] place-items-center px-3 py-3"><div id="q" class="q-text num" aria-live="off" aria-atomic="true">…</div></div>
          <div id="disp" class="disp num" aria-label="Your answer"></div>
          <div class="pad" id="pad">${PAD.map((k) => k === 'back' ? '<button class="key fn" type="button" data-k="back" aria-label="Delete"><i data-lucide="delete"></i></button>'
            : k === 'go' ? '<button class="key go" type="button" data-k="go" aria-label="Submit answer"><i data-lucide="corner-down-left"></i></button>' : `<button class="key" type="button" data-k="${k}">${k}</button>`).join('')}</div>
        </div>
        <aside class="card hidden self-start p-5 lg:block" aria-label="Live standings"><h2 class="eyebrow mb-2">Live standings</h2><ol id="side" class="rows"></ol></aside>
      </section>`;
    $('#pad').addEventListener('click', (e) => { const b = e.target.closest('[data-k]'); if (b) key(b.dataset.k); });
    $('#skip').onclick = () => submit(true);
    paintPlay();
  }

  function paintPlay() {
    const g = S.game;
    const r = S.room;
    if (S.view !== 'play') return;
    $('#q').textContent = g.q ? g.q.text : '…';
    $('#me').textContent = g.score;
    const disp = $('#disp');
    disp.innerHTML = g.typed ? `${esc(g.typed)}<span class="caret"></span>` : '<span class="caret"></span>';
    disp.className = `disp num${g.flash ? ` ${g.flash}` : ''}`;
    const rows = (r.board || []).map((b) => (b.id === r.you ? { ...b, score: g.score } : b));
    const me = rows.find((b) => b.id === r.you);
    const lead = rows[0];
    $('#strip').textContent = me ? `${ordinal(me.rank)} of ${rows.length}${lead && lead.id !== me.id ? ` · leader ${lead.name} on ${lead.score}` : ' · you are in front'}` : '';
    const show = rows.slice(0, 8);
    if (me && !show.includes(me)) show.push(me);
    $('#side').innerHTML = show.map((b) => `<li class="rk${b.id === r.you ? ' me' : ''}${b.rank === 1 ? ' top' : ''}"><span class="pos">${b.rank}</span><span class="nm">${esc(b.name)}</span><span class="num">${b.score}</span></li>`).join('');
  }

  // the clock: one animation frame loop that reads the server-corrected time
  function frame() {
    S.raf = requestAnimationFrame(frame);
    const r = S.room;
    if (!r || !r.startAt) return;
    const t = serverNow();
    const p = phase();
    if (S.view === 'countdown' || (p === 'countdown' && S.view === 'lobby')) {
      route();
    }
    if (S.view === 'countdown') {
      const left = Math.max(1, Math.ceil((r.startAt - t) / 1000));
      const el = $('#cd');
      if (el && el.textContent !== String(left)) { el.textContent = left; el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; say(String(left)); }
      if (t >= r.startAt) { route(); if (!S.game.q) poll(); }
    } else if (S.view === 'play') {
      const left = Math.max(0, r.endAt - t);
      const secs = Math.ceil(left / 1000);
      const el = $('#t');
      if (el && el.textContent !== String(secs)) {
        el.textContent = secs;
        $('#bar').setAttribute('aria-valuenow', secs);
        if (secs === 10 || secs === 30) say(`${secs} seconds left`);
      }
      $('#bar > i').style.transform = `scaleX(${left / 60000})`;
      $('#bar').classList.toggle('low', secs <= 10);
      if (left === 0) { say("Time's up"); route(); poll(); }
    }
  }

  // ---- answering -----------------------------------------------------------------------------
  function key(k) {
    const g = S.game;
    if (S.view !== 'play') return;
    if (k === 'back') g.typed = g.typed.slice(0, -1);
    else if (k === 'go') return submit(false);
    else if (g.typed.length < 7) g.typed = (g.typed + k).replace(/^0+(?=\d)/, '');
    paintPlay();
  }

  async function submit(skip) {
    const g = S.game;
    if (S.view !== 'play' || g.busy || !g.q || (!skip && !g.typed)) return;
    const n = g.q.n;
    const v = skip ? null : Number(g.typed);
    g.busy = true;
    g.typed = '';
    g.q = { ...g.q, text: g.q.text }; // keep showing it until the next one arrives
    paintPlay();
    let res;
    for (let attempt = 0; attempt < 3 && !res; attempt++) { // an answer is safe to resend: the server counts the first one only
      try { res = await api('POST', { action: 'answer', code: S.code, token: S.token, n, v }); } catch (e) {
        if (e.status && e.status < 500 && e.status !== 429) { g.busy = false; if (/up/.test(e.message)) { route(); poll(); } else toast(e.message); return; }
        await new Promise((ok) => setTimeout(ok, 300));
      }
    }
    g.busy = false;
    if (!res) { toast('Connection trouble. Your last answer may not have counted.'); return paintPlay(); }
    if (res.r === 'c') { g.score++; g.correct++; } else if (res.r === 'w') { g.score--; g.wrong++; }
    g.flash = res.r === 'c' ? 'ok' : res.r === 'w' ? 'bad' : '';
    g.q = res.next || { n: n + 1, text: 'All done' };
    paintPlay();
    const fb = $('#fb');
    if (fb) { fb.textContent = res.r === 'c' ? '+1' : res.r === 'w' ? '−1' : ''; fb.style.color = res.r === 'c' ? 'var(--good)' : 'var(--bad)'; }
    setTimeout(() => { if (g.flash) { g.flash = ''; paintPlay(); } if ($('#fb')) $('#fb').textContent = ''; }, 380);
  }

  document.addEventListener('keydown', (e) => {
    if (S.view !== 'play' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^\d$/.test(e.key)) key(e.key);
    else if (e.key === 'Backspace') key('back');
    else if (e.key === 'Enter') { if (document.activeElement && document.activeElement.closest('#pad')) return; e.preventDefault(); key('go'); }
    else if (e.key === 's' || e.key === 'S') submit(true);
    else return;
    if (e.key !== 'Enter') e.preventDefault();
  });

  // ---- results -------------------------------------------------------------------------------
  function renderResults() {
    view.innerHTML = `
      <section class="mx-auto grid max-w-[760px] gap-6">
        <div class="rise text-center">
          <p class="eyebrow" id="r-eye">Time</p>
          <h1 tabindex="-1" class="mt-2 text-[clamp(2.2rem,7vw,3.8rem)] font-semibold leading-[1.05]" id="r-h">Tallying…</h1>
          <p class="sub mt-2" id="r-sub"></p>
          <p class="mt-3"><span class="tag" id="r-set"></span></p>
        </div>
        <div class="rise card p-5 sm:p-7" style="--i:2"><ol id="rank" class="rows scroll"></ol></div>
        <div class="rise flex flex-wrap items-center justify-center gap-3" style="--i:3" id="acts"></div>
      </section>`;
  }

  function updateResults() {
    const r = S.room;
    if (!r.board) return;
    const done = r.status === 'final';
    const me = r.board.find((b) => b.id === r.you);
    const tied = me && r.board.filter((b) => b.rank === me.rank).length > 1;
    $('#r-eye').textContent = done ? `Final ranking · ${r.board.length} player${r.board.length === 1 ? '' : 's'}` : 'Time';
    $('#r-h').textContent = !done ? 'Tallying…' : !me ? 'Round over' : r.board.length === 1 ? `You scored ${me.score}` : me.rank === 1 ? (tied ? 'Tied for first' : 'You win') : `${tied ? 'Tied ' : ''}${ordinal(me.rank)} place`;
    $('#r-sub').textContent = me ? `${me.correct} correct · ${me.wrong} wrong · ${me.score} point${Math.abs(me.score) === 1 ? '' : 's'}` : '';
    $('#r-set').textContent = `${settings(r)} · 60 seconds`;
    const sig = JSON.stringify(r.board) + r.next + done;
    if ($('#rank').dataset.sig !== sig) {
      $('#rank').dataset.sig = sig;
      $('#rank').innerHTML = r.board.map((b) => `<li class="rk${b.id === r.you ? ' me' : ''}${b.rank === 1 ? ' top' : ''}" ${b.id === r.you ? 'aria-current="true"' : ''}><span class="pos">${b.rank}</span><span class="nm">${esc(b.name)}${b.id === r.you ? ' <span class="text-dim">(you)</span>' : ''}${b.rank === 1 && done ? ' <span class="tag">Top</span>' : ''}</span><span class="num text-right"><b class="font-medium">${b.score}</b>${b.correct !== undefined ? `<span class="ml-2 text-xs text-dim">${b.correct}/${b.wrong}</span>` : ''}</span></li>`).join('');
      const mine = $('#rank .me'); if (mine) mine.scrollIntoView({ block: 'nearest' });
      if (done) say($('#r-h').textContent);
      $('#acts').innerHTML = done ? `
        <button class="btn btn-primary" id="again" type="button"><i data-lucide="rotate-ccw"></i>${r.next ? 'Join the rematch' : 'Rematch'}</button>
        <button class="btn" id="home" type="button">Leave</button>` : '';
      if (done) {
        $('#again').onclick = rematch;
        $('#home').onclick = leave;
        icons();
      }
    }
  }

  async function rematch() {
    const btn = $('#again'); btn.disabled = true;
    try {
      let next = S.room.next;
      if (!next) next = (await api('POST', { action: 'again', code: S.code })).state.next;
      const name = (S.room.players.find((p) => p.id === S.room.you) || {}).name || S.name;
      ls.del(`sixty.seat.${S.code}`);
      await join(next, name);
    } catch (x) { toast(x.message); btn.disabled = false; }
  }

  // ---- boot ----------------------------------------------------------------------------------
  const asked = (new URLSearchParams(location.search).get('room') || '').toUpperCase();
  if (CODE_RE.test(asked)) enter(asked); else home();
})();
