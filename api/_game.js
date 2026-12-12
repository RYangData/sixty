// The rules of Sixty: question generation, scoring and ranking. No I/O, no secrets.
'use strict';

const DURATION = 60000; // ms of play, on the server's clock
const COUNTDOWN = 4000; // ms between "start" and the first question
const GRACE = 2500; // ms after the end that in-flight answers may still land before results are final
const MAX_PLAYERS = 100;
const MAX_Q = 400; // hard ceiling on questions in one round
const MIN_GAP = 150; // ms: nobody answers faster than this, so question n cannot be asked before n*MIN_GAP
const DIFFS = ['easy', 'medium', 'hard'];
const OPS = ['mixed', 'add', 'sub', 'mul', 'div'];

// Operand ranges per difficulty, [lo, hi] inclusive. Every answer is a whole number >= 0
// (the pad has no minus key), so subtraction never goes negative and division always divides.
//   add: a + b, both from add
//   sub: a − b with a from sub[0] and b from sub[1] capped at a
//   mul: a × b with a from mul[0], b from mul[1]
//   div: (b × q) ÷ b with divisor b from div[0] and answer q from div[1]
//   sq:  n² (mixed only)
// w = weights for [add, sub, mul, div, square] when the operation is "mixed".
const SPEC = {
  easy: { w: [4, 3, 2, 1, 0], add: [2, 20], sub: [[5, 20], [1, 20]], mul: [[2, 9], [2, 9]], div: [[2, 9], [2, 9]], sq: [2, 9] },
  medium: { w: [3, 3, 3, 2, 1], add: [10, 99], sub: [[20, 99], [10, 99]], mul: [[2, 12], [11, 25]], div: [[2, 12], [11, 25]], sq: [3, 15] },
  hard: { w: [2, 2, 3, 2, 1], add: [100, 999], sub: [[100, 999], [10, 999]], mul: [[11, 99], [11, 99]], div: [[11, 30], [11, 99]], sq: [11, 30] },
};

// words: an array of uint32 (from a keyed hash on the server). Same words, same question.
function question(diff, words, op = 'mixed') {
  const s = SPEC[diff] || SPEC.medium;
  let i = 0;
  const next = () => words[i++ % words.length];
  const int = (lo, hi) => lo + Math.floor((next() / 4294967296) * (hi - lo + 1));
  let k = OPS.indexOf(op) - 1; // 0 add, 1 sub, 2 mul, 3 div; -1 = mixed
  if (k < 0) {
    const total = s.w.reduce((a, b) => a + b, 0);
    let pick = int(0, total - 1);
    k = 0;
    while (pick >= s.w[k]) pick -= s.w[k++];
  }
  if (k === 0) { const a = int(...s.add); const b = int(...s.add); return { text: `${a} + ${b}`, answer: a + b }; }
  if (k === 1) { const a = int(...s.sub[0]); const b = int(s.sub[1][0], Math.min(s.sub[1][1], a)); return { text: `${a} − ${b}`, answer: a - b }; }
  if (k === 2) { const a = int(...s.mul[0]); const b = int(...s.mul[1]); return { text: `${a} × ${b}`, answer: a * b }; }
  if (k === 3) { const b = int(...s.div[0]); const q = int(...s.div[1]); return { text: `${b * q} ÷ ${b}`, answer: q }; }
  const n = int(...s.sq);
  return { text: `${n}²`, answer: n * n };
}

// Scoring in one line: +1 for a correct answer, −1 for a wrong one, skipping is free.
// marks: [{ id, n, r, at }] with r in c (correct) | w (wrong) | s (skipped). Only the first
// mark for a given player and question counts, so a second try at the same question is void.
// Ranking: score, then more correct answers, then shared place (competition ranking: 1, 1, 3).
function tally(marks, roster) {
  const rows = new Map(roster.map((p) => [p.id, { id: p.id, name: p.name, score: 0, correct: 0, wrong: 0, skipped: 0 }]));
  const seen = new Set();
  for (const m of [...marks].sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1))) {
    const row = rows.get(m.id);
    const k = `${m.id}/${m.n}`;
    if (!row || seen.has(k) || !(m.n >= 0 && m.n < MAX_Q)) continue;
    seen.add(k);
    if (m.r === 'c') { row.correct++; row.score++; } else if (m.r === 'w') { row.wrong++; row.score--; } else if (m.r === 's') row.skipped++;
  }
  const out = [...rows.values()].sort((a, b) => b.score - a.score || b.correct - a.correct || (a.id < b.id ? -1 : 1));
  out.forEach((r, i) => {
    const p = out[i - 1];
    r.rank = p && p.score === r.score && p.correct === r.correct ? p.rank : i + 1;
  });
  return out;
}

module.exports = { DURATION, COUNTDOWN, GRACE, MAX_PLAYERS, MAX_Q, MIN_GAP, DIFFS, OPS, SPEC, question, tally };
