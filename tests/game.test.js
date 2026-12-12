const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const G = require('../api/_game.js');

const words = (seed) => { const h = crypto.createHash('sha256').update(String(seed)).digest(); return Array.from({ length: 8 }, (_, i) => h.readUInt32BE(i * 4)); };
const solve = (text) => {
  let m;
  if ((m = text.match(/^(\d+) \+ (\d+)$/))) return +m[1] + +m[2];
  if ((m = text.match(/^(\d+) − (\d+)$/))) return +m[1] - +m[2];
  if ((m = text.match(/^(\d+) × (\d+)$/))) return +m[1] * +m[2];
  if ((m = text.match(/^(\d+) ÷ (\d+)$/))) return +m[1] / +m[2];
  if ((m = text.match(/^(\d+)²$/))) return Number(m[1]) ** 2;
  throw new Error(`unparsed ${text}`);
};

test('same words give the same question; the text really encodes the answer', () => {
  for (const d of G.DIFFS) for (let i = 0; i < 2000; i++) {
    const a = G.question(d, words(i)); const b = G.question(d, words(i));
    assert.deepEqual(a, b);
    assert.equal(solve(a.text), a.answer, a.text);
    assert.ok(Number.isInteger(a.answer) && a.answer >= 0, `${d}: ${a.text}`);
  }
});

test('difficulty changes the size of the numbers', () => {
  const mean = (d) => Array.from({ length: 1000 }, (_, i) => G.question(d, words(i)).answer).reduce((a, b) => a + b) / 1000;
  assert.ok(mean('easy') < mean('medium') && mean('medium') < mean('hard'));
  const ops = (d) => new Set(Array.from({ length: 500 }, (_, i) => G.question(d, words(i)).text.replace(/[\d\s]/g, '')));
  assert.ok(!ops('easy').has('²'), 'easy has no squares');
  assert.ok(ops('medium').has('²') && ops('hard').has('÷') && ops('hard').has('×'));
});

const roster = ['a', 'b', 'c', 'd'].map((id) => ({ id, name: id.toUpperCase() }));
const mark = (id, n, r, at) => ({ id, n, r, at, key: `${id}/${n}/${r}` });

test('scoring: +1 correct, -1 wrong, skip is free', () => {
  const rows = G.tally([mark('a', 0, 'c', 1), mark('a', 1, 'c', 2), mark('a', 2, 'w', 3), mark('a', 3, 's', 4)], roster);
  const a = rows.find((r) => r.id === 'a');
  assert.deepEqual([a.score, a.correct, a.wrong, a.skipped], [1, 2, 1, 1]);
});

test('only the first attempt at a question counts, so retrying cannot turn a miss into a hit', () => {
  const rows = G.tally([mark('a', 0, 'w', 5), mark('a', 0, 'c', 9)], roster);
  assert.deepEqual([rows[0].id, rows.find((r) => r.id === 'a').score], [rows[0].id, -1]);
  const first = G.tally([mark('a', 0, 'c', 9), mark('a', 0, 'w', 5)], roster).find((r) => r.id === 'a'); // order of arrival does not matter, time does
  assert.equal(first.score, -1);
});

test('answers from people outside the roster, or for impossible questions, are ignored', () => {
  const rows = G.tally([mark('zz', 0, 'c', 1), mark('a', -1, 'c', 1), mark('a', G.MAX_Q, 'c', 1)], roster);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.score === 0));
});

test('ranking: score, then more correct, then a shared place', () => {
  const rows = G.tally([
    mark('a', 0, 'c', 1), mark('a', 1, 'c', 2), // a: 2 correct, 0 wrong -> 2
    mark('b', 0, 'c', 1), mark('b', 1, 'c', 2), mark('b', 2, 'c', 3), mark('b', 3, 'w', 4), // b: 3-1 -> 2, more correct
    mark('c', 0, 'c', 1), mark('c', 1, 'c', 2), // c ties a exactly
  ], roster);
  assert.deepEqual(rows.map((r) => [r.id, r.rank]), [['b', 1], ['a', 2], ['c', 2], ['d', 4]]);
});

// ---- settings: one operation at a chosen difficulty ----------------------------------------
const SYM = { add: '+', sub: '−', mul: '×', div: '÷' };
const parts = (text) => text.split(' ').filter((_, i) => i !== 1).map(Number);
const within = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;
const EXPECT = { // the ranges the owner asked for, written out by hand rather than read from SPEC
  add: { easy: [[2, 20], [2, 20]], medium: [[10, 99], [10, 99]], hard: [[100, 999], [100, 999]] },
  sub: { easy: [[5, 20], [1, 20]], medium: [[20, 99], [10, 99]], hard: [[100, 999], [10, 999]] },
  mul: { easy: [[2, 9], [2, 9]], medium: [[2, 12], [11, 25]], hard: [[11, 99], [11, 99]] },
  div: { easy: [[2, 9], [2, 9]], medium: [[2, 12], [11, 25]], hard: [[11, 30], [11, 99]] }, // [divisor, answer]
};

for (const op of ['add', 'sub', 'mul', 'div']) {
  for (const d of G.DIFFS) {
    test(`${op} / ${d}: only ${SYM[op]}, operands in range, answer correct and whole`, () => {
      const [r1, r2] = EXPECT[op][d];
      const lo = [Infinity, Infinity]; const hi = [-Infinity, -Infinity];
      for (let i = 0; i < 3000; i++) {
        const q = G.question(d, words(`${op}${d}${i}`), op);
        assert.equal(q.text.split(' ')[1], SYM[op], q.text);
        assert.equal(solve(q.text), q.answer, q.text);
        assert.ok(Number.isInteger(q.answer) && q.answer >= 0, `${q.text} = ${q.answer}`);
        let [a, b] = parts(q.text);
        if (op === 'div') { assert.equal(a % b, 0, q.text); [a, b] = [b, q.answer]; }
        assert.ok(within(a, r1) && within(b, r2), `${op}/${d} ${q.text}`);
        if (op === 'sub') assert.ok(b <= a, `never negative: ${q.text}`);
        [a, b].forEach((v, j) => { lo[j] = Math.min(lo[j], v); hi[j] = Math.max(hi[j], v); });
      }
      // the whole range is used, not just a corner of it (sub's second number is capped by the first)
      assert.deepEqual([lo[0], hi[0]], r1, `${op}/${d} first operand spans its range`);
      assert.equal(lo[1], r2[0]);
      if (op !== 'sub') assert.equal(hi[1], r2[1]);
    });
  }
}

test('mixed (and an unknown or missing operation) keeps the old blend of all four plus squares', () => {
  for (const d of G.DIFFS) for (let i = 0; i < 200; i++) {
    const w = words(`m${d}${i}`);
    assert.deepEqual(G.question(d, w), G.question(d, w, 'mixed'));
    assert.deepEqual(G.question(d, w, 'nope'), G.question(d, w, 'mixed'));
  }
  const ops = new Set(Array.from({ length: 500 }, (_, i) => G.question('hard', words(i), 'mixed').text.replace(/[\d\s]/g, '')));
  assert.deepEqual([...ops].sort(), ['+', '×', '÷', '²', '−'].sort());
});

test('multiplication gets harder with difficulty', () => {
  const mean = (d) => Array.from({ length: 1000 }, (_, i) => G.question(d, words(i), 'mul').answer).reduce((a, b) => a + b) / 1000;
  assert.ok(mean('easy') < mean('medium') && mean('medium') < mean('hard'));
});
