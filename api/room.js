// Online rooms for Sixty: one endpoint, same origin, no accounts.
//   GET  /api/room?code=ABCD[&q=first|resume]   -> the room as this caller may see it
//   POST /api/room {action: create|join|start|kick|leave|again|answer, ...}
//
// Layout of the store (see _store.js; every marker is an empty file, the path is the data):
//   r/CODE/meta/<diff>/<nonce>/<op> room settings (no <op> on older rooms: mixed)
//   r/CODE/p/<id>/<name64>          a seat
//   r/CODE/out/<id>                 left or removed (lobby only)
//   r/CODE/start/<startAtMs>        the host pressed start; startAt is the server's clock
//   r/CODE/next/<CODE2>             rematch room
//   a/CODE/<id>/<n>/<c|w|s>         one answer: question n, correct / wrong / skipped
//   rl/<kind>/<ip>/<hour>/<rand>    per-network rate-limit tickets
//
// Why it scales to a hundred players: a seat and a round token are signed (HMAC), so an answer
// is verified with no store read, judged from the seed, and costs exactly one marker write.
// The standings are one prefix listing, shared by every poll that lands within a second.
const crypto = require('node:crypto');

const G = require('./_game.js');
const store = require('./_store.js');

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O: they read as 1 and 0
const CODE = /^[A-HJ-NP-Z]{4}$/;
const ROOM_LIFE = 24 * 3600e3;
const FRESH = 800; // ms a room listing is reused, so a hundred polls cost a handful of reads
const ANSWERS_FRESH = 1000;
const LIMITS = { create: 15, join: 250 }; // per network per hour

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// ---- secrets and signatures ------------------------------------------------------------------
let devSecret;
function secret() {
  if (process.env.MM_SECRET) return process.env.MM_SECRET;
  if (process.env.BLOB_READ_WRITE_TOKEN) return crypto.createHash('sha256').update(`sixty|${process.env.BLOB_READ_WRITE_TOKEN}`).digest('hex');
  return (devSecret ||= crypto.randomBytes(32).toString('hex'));
}
const sign = (s) => crypto.createHmac('sha256', secret()).update(s).digest('hex').slice(0, 32);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const seatFor = (code, id) => `${id}.${sign(`seat|${code}|${id}`)}`;
function seatOf(req, code) {
  const [id, sig] = String(req.headers['x-seat'] || '').split('.');
  return id && sig && /^[0-9a-f]{6}$/.test(id) && same(sig, sign(`seat|${code}|${id}`)) ? id : null;
}
function tokenFor(code, meta, startAt) {
  const body = Buffer.from(JSON.stringify({ c: code, d: meta.diff, o: meta.op, n: meta.nonce, s: startAt })).toString('base64url');
  return `${body}.${sign(`tok|${body}`)}`;
}
function readToken(t) {
  const [body, sig] = String(t || '').split('.');
  if (!body || !sig || !same(sig, sign(`tok|${body}`))) return fail(403, 'Your game session is not valid.');
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return fail(403, 'Your game session is not valid.'); }
}

// The nth question of a room. Only the server can compute it: the hash is keyed with the secret.
function questionAt(code, diff, op, nonce, n) {
  const h = crypto.createHmac('sha256', secret()).update(`q|${code}|${nonce}|${n}`).digest();
  return G.question(diff, Array.from({ length: 8 }, (_, i) => h.readUInt32BE(i * 4)), op);
}
const shown = (code, diff, op, nonce, n) => (n < G.MAX_Q ? { n, text: questionAt(code, diff, op, nonce, n).text } : null);

// ---- reading a room --------------------------------------------------------------------------
const cache = new Map(); // key -> { at, p: Promise }
function cached(key, ttl, fn, fresh) {
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < ttl) return hit.p;
  const p = fn();
  cache.set(key, { at: Date.now(), p });
  p.catch(() => cache.delete(key));
  if (cache.size > 600) cache.delete(cache.keys().next().value);
  return p;
}

async function load(code, fresh) {
  const blobs = await cached(`r/${code}`, FRESH, () => store.list(`r/${code}/`), fresh);
  const items = blobs.map((b) => ({ at: b.at, path: b.path, part: b.path.split('/').slice(2) }))
    .sort((a, b) => a.at - b.at || (a.path < b.path ? -1 : 1));
  const first = (kind) => items.find((i) => i.part[0] === kind);
  const meta = first('meta');
  if (!meta || Date.now() - meta.at > ROOM_LIFE) return null;
  const out = {};
  for (const { part, at } of items) if (part[0] === 'out' && !(part[1] in out)) out[part[1]] = at;
  const players = [];
  for (const { part, at } of items) {
    if (part[0] === 'p' && !players.some((p) => p.id === part[1])) players.push({ id: part[1], name: Buffer.from(part[2], 'base64url').toString('utf8'), at });
  }
  const st = first('start');
  const cutoff = st ? st.at : Infinity; // nobody who sat down after the host pressed start is in the game
  const roster = players.filter((p) => p.at <= cutoff && !(p.id in out && out[p.id] <= cutoff)).slice(0, G.MAX_PLAYERS);
  const next = first('next');
  return {
    code, diff: G.DIFFS.includes(meta.part[1]) ? meta.part[1] : 'medium', nonce: meta.part[2], op: G.OPS.includes(meta.part[3]) ? meta.part[3] : 'mixed',
    roster, startAt: st ? Number(st.part[1]) : null, next: next ? next.part[1] : null,
  };
}

const statusOf = (room, now) => {
  if (!room.startAt) return 'lobby';
  const end = room.startAt + G.DURATION;
  return now < room.startAt ? 'countdown' : now < end ? 'play' : now < end + G.GRACE ? 'tally' : 'final';
};

async function board(room, now) {
  const done = statusOf(room, now) === 'final' && now > room.startAt + G.DURATION + G.GRACE + ANSWERS_FRESH;
  const blobs = await cached(done ? `a/${room.code}/final` : `a/${room.code}`, done ? 3600e3 : ANSWERS_FRESH, () => store.list(`a/${room.code}/`));
  const marks = [];
  for (const b of blobs) {
    const [, , id, n, r] = b.path.split('/');
    marks.push({ id, n: Number(n), r, at: b.at, key: b.path });
  }
  return G.tally(marks, room.roster);
}

function view(room, me, now, rows, question) {
  const status = statusOf(room, now);
  const inGame = !!me && room.roster.some((p) => p.id === me);
  const detail = status === 'tally' || status === 'final';
  return {
    code: room.code, status, now, diff: room.diff, op: room.op, duration: G.DURATION, max: G.MAX_PLAYERS,
    startAt: room.startAt, endAt: room.startAt && room.startAt + G.DURATION,
    host: room.roster[0] ? room.roster[0].id : null, you: inGame ? me : null, next: room.next,
    players: room.roster.map(({ id, name }) => ({ id, name })),
    board: inGame && rows ? rows.map((r) => (detail ? r : { id: r.id, name: r.name, score: r.score, rank: r.rank })) : undefined,
    token: inGame && (status === 'countdown' || status === 'play') ? tokenFor(room.code, room, room.startAt) : undefined,
    question: inGame && status === 'play' ? question : undefined,
  };
}

// ---- writing ---------------------------------------------------------------------------------
function cleanName(name) {
  const s = String(name ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  return s || fail(400, 'Add a name first.');
}

async function seat(code, name) {
  const id = crypto.randomBytes(3).toString('hex');
  const path = `r/${code}/p/${id}/${Buffer.from(name).toString('base64url')}`;
  await store.add(path);
  return { id, path, seat: seatFor(code, id) };
}

// Anyone can open rooms and sit down, so each network gets an hourly allowance of each.
async function allow(req, kind) {
  if (process.env.MM_NO_RATE_LIMIT && !process.env.VERCEL) return;
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
  const prefix = `rl/${kind}/${sign(`ip|${ip}`).slice(0, 16)}/${Math.floor(Date.now() / 3600e3)}/`;
  if ((await store.list(prefix)).length >= LIMITS[kind]) fail(429, kind === 'create' ? 'Too many rooms from this network. Try again in a while.' : 'Too many joins from this network. Try again in a while.');
  await store.add(prefix + crypto.randomBytes(4).toString('hex'));
}

// Rooms are throwaway: now and then, clear out rooms older than two days.
async function sweep() {
  if (Math.random() > 0.25) return;
  const old = (await store.list('r/')).filter((b) => Date.now() - b.at > 2 * ROOM_LIFE);
  const codes = [...new Set(old.filter((b) => b.path.split('/')[2] === 'meta').map((b) => b.path.split('/')[1]))].slice(0, 15);
  const gone = old.filter((b) => codes.includes(b.path.split('/')[1])).map((b) => b.path);
  for (const c of codes) gone.push(...(await store.list(`a/${c}/`)).map((b) => b.path));
  const rl = (await store.list('rl/')).filter((b) => Date.now() - b.at > 2 * 3600e3).map((b) => b.path);
  for (let i = 0; i < gone.length + rl.length && i < 3000; i += 1000) await store.remove([...gone, ...rl].slice(i, i + 1000));
}

async function open(diff, op) {
  await sweep().catch(() => {});
  let code;
  for (let tries = 0; ; tries++) {
    code = Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
    if (!(await store.list(`r/${code}/`)).length) break;
    if (tries === 5) fail(503, 'Could not open a room. Try again.');
  }
  await store.add(`r/${code}/meta/${diff}/${crypto.randomBytes(8).toString('hex')}/${op}`);
  return code;
}

const inRoster = (room, id) => !!id && room.roster.some((p) => p.id === id);

const actions = {
  async create(req, body) {
    await allow(req, 'create');
    const name = cleanName(body.name);
    const diff = G.DIFFS.includes(body.diff) ? body.diff : fail(400, 'Pick easy, medium or hard.');
    const op = body.op === undefined ? 'mixed' : G.OPS.includes(body.op) ? body.op : fail(400, 'Pick mixed, addition, subtraction, multiplication or division.');
    const code = await open(diff, op);
    const s = await seat(code, name);
    return { code, seat: s.seat, me: s.id };
  },

  async join(req, body, code, room) {
    await allow(req, 'join');
    const name = cleanName(body.name);
    if (room.startAt) fail(409, 'That game has already started.');
    if (room.roster.length >= G.MAX_PLAYERS) fail(409, `That room is full (${G.MAX_PLAYERS} players).`);
    const s = await seat(code, name);
    const after = await load(code, true);
    if (!inRoster(after, s.id)) { // lost a race for the last seat, or the host pressed start
      await store.remove([s.path]);
      fail(409, after.startAt ? 'That game has already started.' : `That room is full (${G.MAX_PLAYERS} players).`);
    }
    return { code, seat: s.seat, me: s.id };
  },

  async start(req, body, code, room, me) {
    if (!me || me !== room.roster[0]?.id) fail(403, 'Only the host can start the game.');
    if (!room.startAt) await store.add(`r/${code}/start/${Date.now() + G.COUNTDOWN}`);
    return {};
  },

  // The host can remove someone from the lobby (a stray tab, or a stranger who found the code).
  async kick(req, body, code, room, me) {
    if (!me || me !== room.roster[0]?.id) fail(403, 'Only the host can remove players.');
    if (room.startAt) fail(409, 'The game has already started.');
    if (body.player !== me && inRoster(room, body.player)) await store.add(`r/${code}/out/${body.player}`);
    return {};
  },

  async leave(req, body, code, room, me) {
    if (inRoster(room, me) && !room.startAt) await store.add(`r/${code}/out/${me}`);
    return { me: null };
  },

  // A rematch: a fresh room with the same settings, linked from this one. First click makes it.
  async again(req, body, code, room, me) {
    if (!inRoster(room, me)) fail(403, 'You are not in this game.');
    if (statusOf(room, Date.now()) !== 'final') fail(409, 'The game is not over yet.');
    if (!room.next) {
      await allow(req, 'create');
      await store.add(`r/${code}/next/${await open(room.diff, room.op)}`);
    }
    return {};
  },
};

// The hot path: verify, judge, record. No store read at all.
async function answer(req, body) {
  const t = readToken(body.token);
  const id = seatOf(req, t.c);
  if (!id) fail(403, 'You are not in this game.');
  const now = Date.now();
  if (now < t.s) fail(409, 'The round has not started yet.');
  if (now >= t.s + G.DURATION) fail(409, "Time's up.");
  const n = body.n;
  if (!Number.isInteger(n) || n < 0 || n >= G.MAX_Q || n > (now - t.s) / G.MIN_GAP) fail(400, 'That question is not open.');
  const v = body.v;
  if (v !== null && !(Number.isInteger(v) && v >= 0 && v <= 9999999)) fail(400, 'A whole number, please.');
  const r = v === null ? 's' : v === questionAt(t.c, t.d, t.o, t.n, n).answer ? 'c' : 'w';
  await store.add(`a/${t.c}/${id}/${n}/${r}`);
  return { r, next: shown(t.c, t.d, t.o, t.n, n + 1), now: Date.now(), endAt: t.s + G.DURATION };
}

async function bodyOf(req) {
  let raw = req.body; // Vercel parses it; plain Node does not
  if (raw === undefined) {
    raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2000) fail(413, 'Too much.');
    }
  }
  if (typeof raw !== 'string') return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (raw.length > 2000) fail(413, 'Too much.');
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return fail(400, 'Bad request.'); }
}

module.exports = async function handler(req, res) {
  const send = (status, data) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(data));
  };
  try {
    if (req.method === 'GET') {
      const params = new URL(req.url, 'http://x').searchParams;
      const code = params.get('code') || '';
      const room = CODE.test(code) && await load(code);
      if (!room) fail(404, 'No room with that code. It may have expired.');
      const me = seatOf(req, code);
      const now = Date.now();
      const status = statusOf(room, now);
      const rows = inRoster(room, me) && status !== 'lobby' && status !== 'countdown' ? await board(room, now) : null;
      let question = null;
      if (status === 'play' && inRoster(room, me)) {
        const q = params.get('q');
        if (q === 'first') question = shown(code, room.diff, room.op, room.nonce, 0);
        else if (q === 'resume') { // after a refresh: carry on from the player's next unanswered question
          const done = (await store.list(`a/${code}/${me}/`)).map((b) => Number(b.path.split('/')[3]));
          question = shown(code, room.diff, room.op, room.nonce, done.length ? Math.max(...done) + 1 : 0);
        }
      }
      return send(200, { state: view(room, me, now, rows, question) });
    }
    if (req.method !== 'POST') fail(405, 'Method not allowed.');
    const body = await bodyOf(req);
    if (body.action === 'answer') return send(200, await answer(req, body));
    const act = Object.hasOwn(actions, body.action) ? actions[body.action] : fail(400, 'Unknown action.');
    let code = typeof body.code === 'string' ? body.code : '';
    let room = null;
    let me = null;
    if (body.action !== 'create') {
      room = CODE.test(code) && await load(code, true);
      if (!room) fail(404, 'No room with that code. It may have expired.');
      me = seatOf(req, code);
    }
    const made = await act(req, body, code, room, me);
    code = made.code || code;
    room = await load(code, true);
    const now = Date.now();
    const who = 'me' in made ? made.me : me;
    const status = statusOf(room, now);
    const rows = inRoster(room, who) && status !== 'lobby' && status !== 'countdown' ? await board(room, now) : null;
    return send(200, { seat: made.seat, state: view(room, who, now, rows, null) });
  } catch (err) {
    if (!err.status) console.error(err);
    return send(err.status || 500, { error: err.status ? err.message : 'Something went wrong. Try again.' });
  }
};
