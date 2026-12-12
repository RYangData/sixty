const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

process.env.MM_NO_RATE_LIMIT = '1';
const handler = require('../api/room.js');
const G = require('../api/_game.js');

// Call the handler like Vercel would, in-process.
async function call(method, { body, seat, query = '', ip } = {}) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
    method, url: `/api/room${query}`, headers: { ...(seat ? { 'x-seat': seat } : {}), ...(ip ? { 'x-forwarded-for': ip } : {}) },
  });
  let status; let text = '';
  const res = { setHeader() {}, set statusCode(v) { status = v; }, end(s) { text = s; } };
  await handler(req, res);
  return { status, ...JSON.parse(text) };
}
const post = (body, seat, extra) => call('POST', { body, seat, ...extra });
const get = (code, seat, q) => call('GET', { query: `?code=${code}${q ? `&q=${q}` : ''}`, seat });

async function room(names, diff = 'medium') {
  const first = await post({ action: 'create', name: names[0], diff });
  const players = [{ name: names[0], seat: first.seat, id: first.state.you }];
  for (const name of names.slice(1)) {
    const j = await post({ action: 'join', code: first.state.code, name });
    players.push({ name, seat: j.seat, id: j.state.you });
  }
  return { code: first.state.code, players, host: players[0] };
}

// A clock the tests can wind forward.
function clock(t) {
  let now = Date.now();
  const real = Date.now;
  t.mock.method(Date, 'now', () => now);
  t.after(() => { Date.now = real; });
  return { advance: (ms) => { now += ms; }, set: (v) => { now = v; } };
}

// Solve a question the way a player would (the text is the only thing the client gets).
const solve = (text) => {
  let m;
  if ((m = text.match(/^(\d+) \+ (\d+)$/))) return +m[1] + +m[2];
  if ((m = text.match(/^(\d+) − (\d+)$/))) return +m[1] - +m[2];
  if ((m = text.match(/^(\d+) × (\d+)$/))) return +m[1] * +m[2];
  if ((m = text.match(/^(\d+) ÷ (\d+)$/))) return +m[1] / +m[2];
  if ((m = text.match(/^(\d+)²$/))) return Number(m[1]) ** 2;
};

test('create, join, and the lobby lists everyone', async () => {
  const r = await room(['Ana', 'Ben', 'Cy']);
  const s = await get(r.code, r.host.seat);
  assert.equal(s.state.status, 'lobby');
  assert.deepEqual(s.state.players.map((p) => p.name), ['Ana', 'Ben', 'Cy']);
  assert.equal(s.state.host, r.host.id);
  assert.equal(s.state.token, undefined);
});

test('input is validated', async () => {
  assert.equal((await post({ action: 'create', name: '   ', diff: 'easy' })).status, 400);
  assert.equal((await post({ action: 'create', name: 'A', diff: 'nightmare' })).status, 400);
  assert.equal((await post({ action: 'nope' })).status, 400);
  assert.equal((await post({ action: 'join', code: 'zzzz', name: 'A' })).status, 404);
  assert.equal((await get('A1B2')).status, 404);
  assert.equal((await call('PUT')).status, 405);
  const long = await post({ action: 'create', name: '<b>x</b>'.repeat(10), diff: 'easy' });
  assert.ok(long.state.players[0].name.length <= 16);
  const big = await post({ action: 'create', name: 'A', diff: 'easy', junk: 'x'.repeat(5000) });
  assert.ok([413, 200].includes(big.status));
});

test('only the host can start or remove players', async () => {
  const r = await room(['Ana', 'Ben', 'Cy']);
  assert.equal((await post({ action: 'start', code: r.code }, r.players[1].seat)).status, 403);
  assert.equal((await post({ action: 'start', code: r.code })).status, 403);
  assert.equal((await post({ action: 'kick', code: r.code, player: r.players[2].id }, r.players[1].seat)).status, 403);
  const k = await post({ action: 'kick', code: r.code, player: r.players[2].id }, r.host.seat);
  assert.deepEqual(k.state.players.map((p) => p.name), ['Ana', 'Ben']);
  const left = await post({ action: 'leave', code: r.code }, r.players[1].seat);
  assert.equal(left.state.you, null);
  assert.deepEqual((await get(r.code, r.host.seat)).state.players.map((p) => p.name), ['Ana']);
});

test('a forged or foreign seat is not a seat', async () => {
  const a = await room(['Ana']);
  const b = await room(['Bo']);
  assert.equal((await get(a.code, `${a.host.id}.${'0'.repeat(32)}`)).state.you, null);
  assert.equal((await get(a.code, b.host.seat)).state.you, null);
  assert.equal((await post({ action: 'start', code: a.code }, b.host.seat)).status, 403);
});

test('the round: countdown, play for sixty seconds on the server clock, then final', async (t) => {
  const c = clock(t);
  const r = await room(['Ana', 'Ben']);
  const started = await post({ action: 'start', code: r.code }, r.host.seat);
  const { startAt, endAt } = started.state;
  assert.equal(started.state.status, 'countdown');
  assert.equal(endAt - startAt, 60000);
  assert.ok(startAt > Date.now());
  assert.equal(started.state.question, undefined, 'no question before the start');
  c.set(startAt - 1);
  assert.equal((await get(r.code, r.host.seat, 'first')).state.question, undefined);
  c.set(startAt);
  const play = await get(r.code, r.host.seat, 'first');
  assert.equal(play.state.status, 'play');
  assert.equal(play.state.question.n, 0);
  c.set(endAt - 1);
  assert.equal((await get(r.code, r.host.seat)).state.status, 'play');
  c.set(endAt);
  assert.equal((await get(r.code, r.host.seat)).state.status, 'tally');
  c.set(endAt + G.GRACE);
  assert.equal((await get(r.code, r.host.seat)).state.status, 'final');
});

test('late arrivals are refused once the host has pressed start', async (t) => {
  clock(t);
  const r = await room(['Ana', 'Ben']);
  await post({ action: 'start', code: r.code }, r.host.seat);
  const late = await post({ action: 'join', code: r.code, name: 'Late' });
  assert.equal(late.status, 409);
  assert.match(late.error, /already started/);
});

test('a full room refuses the 101st player and stays correct up to the ceiling', async () => {
  const r = await room(Array.from({ length: G.MAX_PLAYERS }, (_, i) => `P${i}`));
  const s = await get(r.code, r.host.seat);
  assert.equal(s.state.players.length, G.MAX_PLAYERS);
  const over = await post({ action: 'join', code: r.code, name: 'Extra' });
  assert.equal(over.status, 409);
  assert.equal((await get(r.code, r.host.seat)).state.players.length, G.MAX_PLAYERS);
});

async function begin(t, names, diff) {
  const c = clock(t);
  const r = await room(names, diff);
  const st = await post({ action: 'start', code: r.code }, r.host.seat);
  c.set(st.state.startAt);
  const first = await get(r.code, r.host.seat, 'first');
  return { c, r, startAt: st.state.startAt, token: first.state.token, q: first.state.question };
}
const ans = (g, p, n, v, token = g.token) => post({ action: 'answer', token, n, v }, p.seat);

test('the server judges: right, wrong and skipped, and hands out only the next question', async (t) => {
  const g = await begin(t, ['Ana', 'Ben'], 'easy');
  const [ana] = g.r.players;
  const right = await ans(g, ana, 0, solve(g.q.text));
  assert.equal(right.r, 'c');
  assert.equal(right.next.n, 1);
  assert.deepEqual(Object.keys(right).filter((k) => k !== 'status').sort(), ['endAt', 'next', 'now', 'r']); // never the answer, never later questions
  g.c.advance(1000);
  const wrong = await ans(g, ana, 1, solve(right.next.text) + 1);
  assert.equal(wrong.r, 'w');
  g.c.advance(1000);
  assert.equal((await ans(g, ana, 2, null)).r, 's');
  g.c.advance(G.GRACE + 60000);
  const fin = await get(g.r.code, ana.seat);
  const me = fin.state.board.find((b) => b.id === ana.id);
  assert.deepEqual([me.score, me.correct, me.wrong, me.skipped, me.rank], [0, 1, 1, 1, 1]);
});

test('everyone gets the same questions in the same order, and they differ between rooms', async (t) => {
  const g = await begin(t, ['Ana', 'Ben'], 'hard');
  const [ana, ben] = g.r.players;
  const texts = (async (p) => {
    const out = [(await get(g.r.code, p.seat, 'first')).state.question.text];
    for (let n = 0; n < 6; n++) { g.c.advance(500); out.push((await ans(g, p, n, 0)).next.text); }
    return out;
  });
  const a = await texts(ana); const b = await texts(ben);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length);
  const other = await begin(t, ['X', 'Y'], 'hard');
  assert.notDeepEqual([other.q.text, (await ans(other, other.r.players[0], 0, 0)).next.text], a.slice(0, 2));
});

test('guess-spamming does not pay: only the first try at a question counts', async (t) => {
  const g = await begin(t, ['Ana', 'Ben'], 'easy');
  const [ana] = g.r.players;
  const truth = solve(g.q.text);
  assert.equal((await ans(g, ana, 0, truth + 1)).r, 'w');
  g.c.advance(10);
  assert.equal((await ans(g, ana, 0, truth)).r, 'c'); // the reply says so, but the book does not
  g.c.advance(60000 + G.GRACE);
  const me = (await get(g.r.code, ana.seat)).state.board.find((b) => b.id === ana.id);
  assert.deepEqual([me.score, me.correct, me.wrong], [-1, 0, 1]);
});

test('the clock ends the round for everyone together: late answers are refused', async (t) => {
  const g = await begin(t, ['Ana', 'Ben'], 'easy');
  const [ana, ben] = g.r.players;
  g.c.set(g.startAt + 59000);
  assert.equal((await ans(g, ana, 0, solve(g.q.text))).r, 'c');
  g.c.set(g.startAt + 60000);
  for (const p of [ana, ben]) {
    const late = await ans(g, p, 1, 1);
    assert.equal(late.status, 409);
    assert.match(late.error, /Time's up/);
  }
});

test('answers cannot be sent before the start, out of range, or with a bad token or seat', async (t) => {
  const g = await begin(t, ['Ana', 'Ben'], 'easy');
  const [ana, ben] = g.r.players;
  g.c.set(g.startAt - 1);
  assert.equal((await ans(g, ana, 0, 1)).status, 409);
  g.c.set(g.startAt + 1000);
  assert.equal((await ans(g, ana, 399, 1)).status, 400); // question 399 cannot be open after a second
  assert.equal((await ans(g, ana, -1, 1)).status, 400);
  assert.equal((await ans(g, ana, 0, 'x')).status, 400);
  assert.equal((await ans(g, ana, 0, 1.5)).status, 400);
  assert.equal((await ans(g, ana, 0, -3)).status, 400);
  assert.equal((await ans(g, ana, 0, 1, `${g.token.slice(0, -2)}00`)).status, 403);
  assert.equal((await ans(g, ana, 0, 1, 'junk')).status, 403);
  assert.equal((await post({ action: 'answer', token: g.token, n: 0, v: 1 })).status, 403); // no seat
  const other = await room(['Zed']);
  assert.equal((await post({ action: 'answer', token: g.token, n: 0, v: 1 }, other.host.seat)).status, 403); // seat from another room
  assert.equal((await ans(g, ben, 0, solve(g.q.text))).r, 'c'); // and the honest path still works
});

test('a tie is shared, and the ranking is the same for everyone', async (t) => {
  const g = await begin(t, ['Ana', 'Ben', 'Cy']);
  const [ana, ben, cy] = g.r.players;
  let q = g.q;
  for (let n = 0; n < 3; n++) {
    g.c.advance(1000);
    for (const p of [ana, ben]) await ans(g, p, n, solve(q.text));
    q = (await ans(g, cy, n, solve(q.text) + 1)).next; // Cy misses every one
  }
  g.c.set(g.startAt + 60000 + G.GRACE);
  const [a, b] = [await get(g.r.code, ana.seat), await get(g.r.code, cy.seat)];
  assert.deepEqual(a.state.board, b.state.board);
  assert.deepEqual(a.state.board.map((r) => [r.name, r.score, r.rank]).sort(), [['Ana', 3, 1], ['Ben', 3, 1], ['Cy', -3, 3]]); // Ana and Ben share first; Cy is third, not second
});

test('during play the board shows scores only, never counts of anyone\'s answers', async (t) => {
  const g = await begin(t, ['Ana', 'Ben']);
  await ans(g, g.r.players[0], 0, solve(g.q.text));
  g.c.advance(1500);
  const live = await get(g.r.code, g.r.players[1].seat);
  assert.equal(live.state.status, 'play');
  assert.deepEqual(Object.keys(live.state.board[0]).sort(), ['id', 'name', 'rank', 'score']);
  assert.equal(live.state.board[0].score, 1);
});

test('closing a tab mid-game: the player keeps their score and can resume where they were', async (t) => {
  const g = await begin(t, ['Ana', 'Ben'], 'easy');
  const [ana, ben] = g.r.players;
  let q = g.q;
  for (let n = 0; n < 3; n++) { g.c.advance(1000); q = (await ans(g, ana, n, solve(q.text))).next; }
  g.c.advance(1000);
  const back = await get(g.r.code, ana.seat, 'resume'); // fresh page, same seat
  assert.equal(back.state.question.n, 3);
  assert.equal(back.state.question.text, q.text);
  g.c.set(g.startAt + 60000 + G.GRACE);
  const fin = await get(g.r.code, ben.seat); // Ben never answered, the game did not wait for anyone
  assert.equal(fin.state.status, 'final');
  assert.deepEqual(fin.state.board.map((r) => [r.name, r.score]), [['Ana', 3], ['Ben', 0]]);
});

test('spectators and non-members see no board, token or question', async (t) => {
  const g = await begin(t, ['Ana', 'Ben']);
  const outsider = await get(g.r.code);
  assert.equal(outsider.state.status, 'play');
  for (const k of ['board', 'token', 'question']) assert.equal(outsider.state[k], undefined);
});

test('rematch: first click opens a linked room with the same difficulty, others see the same link', async (t) => {
  const g = await begin(t, ['Ana', 'Ben'], 'hard');
  const [ana, ben] = g.r.players;
  assert.equal((await post({ action: 'again', code: g.r.code }, ana.seat)).status, 409); // not over yet
  g.c.set(g.startAt + 60000 + G.GRACE);
  const a = await post({ action: 'again', code: g.r.code }, ana.seat);
  const b = await post({ action: 'again', code: g.r.code }, ben.seat);
  assert.ok(a.state.next && a.state.next === b.state.next);
  assert.equal((await get(a.state.next)).state.diff, 'hard');
});

test('rate limits stop one network opening rooms without end', async () => {
  delete process.env.MM_NO_RATE_LIMIT;
  try {
    const ip = '203.0.113.9';
    let last;
    for (let i = 0; i < 16; i++) last = await post({ action: 'create', name: 'A', diff: 'easy' }, undefined, { ip });
    assert.equal(last.status, 429);
    assert.equal((await post({ action: 'create', name: 'A', diff: 'easy' }, undefined, { ip: '203.0.113.10' })).status, 200);
  } finally { process.env.MM_NO_RATE_LIMIT = '1'; }
});

test('settings: the host picks an operation; it is checked, shown to everyone, and kept on rematch', async (t) => {
  assert.equal((await post({ action: 'create', name: 'A', diff: 'easy', op: 'modulo' })).status, 400);
  const plain = await post({ action: 'create', name: 'A', diff: 'easy' });
  assert.equal(plain.state.op, 'mixed'); // older clients send no op
  const c = clock(t);
  const first = await post({ action: 'create', name: 'Ana', diff: 'hard', op: 'mul' });
  const code = first.state.code;
  const ana = { seat: first.seat };
  const outsider = await get(code);
  assert.deepEqual([outsider.state.op, outsider.state.diff], ['mul', 'hard']); // an invite shows it before joining
  const ben = await post({ action: 'join', code, name: 'Ben' });
  assert.equal(ben.state.op, 'mul');
  const st = await post({ action: 'start', code }, ana.seat);
  c.set(st.state.startAt);
  const token = (await get(code, ana.seat, 'first')).state.token;
  let q = (await get(code, ben.seat, 'first')).state.question;
  for (let n = 0; n < 8; n++) {
    const m = q.text.match(/^(\d+) × (\d+)$/);
    assert.ok(m && +m[1] >= 11 && +m[1] <= 99 && +m[2] >= 11 && +m[2] <= 99, q.text);
    c.advance(400);
    const res = await post({ action: 'answer', token, n, v: +m[1] * +m[2] }, ana.seat);
    assert.equal(res.r, 'c');
    q = res.next;
  }
  c.set(st.state.startAt + 60000 + G.GRACE);
  const fin = await get(code, ben.seat);
  assert.deepEqual([fin.state.status, fin.state.op, fin.state.diff], ['final', 'mul', 'hard']);
  const again = await post({ action: 'again', code }, ana.seat);
  const next = await get(again.state.next);
  assert.deepEqual([next.state.op, next.state.diff], ['mul', 'hard']);
});
