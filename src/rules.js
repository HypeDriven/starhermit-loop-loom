'use strict';

// Loop Loom — pure deterministic rules engine.
// No DOM, no three, no side effects. Single source of truth for legality and scoring.
// Tutorials, hints, the client session and the authoritative server all call this API.

export const RULES_VERSION = 1;
export const CAP_DEFAULT = 4;

// ---------------------------------------------------------------------------
// Seeded random streams (rules stream is separate from decoration/AV streams)
// ---------------------------------------------------------------------------

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function fnv1a(str) {
  let h = 2166136261 >>> 0;
  const s = String(str);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// State model
// ---------------------------------------------------------------------------
// state = {
//   pegs: number[][],   // bottom -> top color indices
//   cap: number,        // max loops per peg
//   capacities?: number[], // per-peg capacities on shaped looms
//   colors: number,
//   seed: number,
//   moves: number,      // committed moves
//   invalid: number,    // rejected action attempts (fairness tiebreak)
//   undos: number,
//   tick: number,       // monotonically increasing turn/tick number
//   status: 'active' | 'won' | 'lost',
//   terminal: null | string, // terminal-state reason
//   moveLimit: number | null,
// }

export function createState(cfg) {
  return {
    pegs: cfg.pegs.map((p) => p.slice()),
    cap: cfg.cap | 0,
    ...(cfg.capacities ? { capacities: cfg.capacities.slice() } : {}),
    ...(cfg.knit ? { knit: {
      stitched: [], order: cfg.knit.order?.slice() ?? null,
      feed: (cfg.knit.feed ?? []).map(({ loops, cap }) => ({ loops: loops.slice(), cap })),
      rackEnabled: !!cfg.knit.rack, rack: null, vacant: cfg.pegs.map(() => false),
    } } : {}),
    colors: cfg.colors | 0,
    seed: cfg.seed >>> 0,
    moves: 0,
    invalid: 0,
    undos: 0,
    tick: 0,
    status: 'active',
    terminal: null,
    moveLimit: cfg.moveLimit == null ? null : cfg.moveLimit | 0,
  };
}

export function cloneState(s) {
  return {
    pegs: s.pegs.map((p) => p.slice()),
    cap: s.cap, colors: s.colors, seed: s.seed,
    ...(s.capacities ? { capacities: s.capacities.slice() } : {}),
    ...(s.knit ? { knit: {
      stitched: s.knit.stitched.slice(), order: s.knit.order?.slice() ?? null,
      feed: s.knit.feed.map(({ loops, cap }) => ({ loops: loops.slice(), cap })),
      rackEnabled: s.knit.rackEnabled,
      rack: s.knit.rack ? { loops: s.knit.rack.loops.slice(), cap: s.knit.rack.cap } : null,
      vacant: s.knit.vacant.slice(),
    } } : {}),
    moves: s.moves, invalid: s.invalid, undos: s.undos,
    tick: s.tick, status: s.status, terminal: s.terminal,
    moveLimit: s.moveLimit,
    ...(s.shuffles ? { shuffles: s.shuffles } : {}),
  };
}

export function pegCapacity(state, peg) { return state.capacities?.[peg] ?? state.cap; }
export function occupied(state, peg) { return !state.knit?.vacant[peg]; }
export function waitingForOrder(state, peg) {
  const knit = state.knit, loops = state.pegs[peg];
  return !!knit?.order && !!loops?.length && loops.length === pegCapacity(state, peg)
    && loops[0] !== knit.order[knit.stitched.length] && loops.every((color) => color === loops[0]);
}

// ---------------------------------------------------------------------------
// Legality
// ---------------------------------------------------------------------------

// Top same-color group of a peg: { color, size } or null.
export function topGroup(state, peg) {
  const p = state.pegs[peg];
  if (!p || p.length === 0) return null;
  const color = p[p.length - 1];
  let size = 1;
  for (let i = p.length - 2; i >= 0 && p[i] === color; i--) size++;
  return { color, size };
}

// Why a move is illegal, or null when it is legal.
export function moveReason(state, from, to) {
  if (state.status !== 'active') return 'round-over';
  if (!Number.isInteger(from) || !Number.isInteger(to)) return 'bad-peg';
  if (from < 0 || to < 0 || from >= state.pegs.length || to >= state.pegs.length) return 'bad-peg';
  if (from === to) return 'same-peg';
  if (!occupied(state, from) || !occupied(state, to)) return 'vacant-peg';
  const src = state.pegs[from];
  if (src.length === 0) return 'empty-source';
  const dst = state.pegs[to];
  if (dst.length >= pegCapacity(state, to)) return 'no-space';
  const g = topGroup(state, from);
  if (dst.length > 0 && dst[dst.length - 1] !== g.color) return 'color-mismatch';
  return null;
}

export function canMove(state, from, to) { return moveReason(state, from, to) === null; }

// How many loops a move would transfer (whole fitting group, order preserved).
export function moveCount(state, from, to) {
  const g = topGroup(state, from);
  const dst = state.pegs[to];
  if (!g || !dst) return 0;
  const free = pegCapacity(state, to) - dst.length;
  return Math.min(g.size, Math.max(0, free));
}

export function legalActions(state) {
  const acts = [];
  if (state.status !== 'active') return acts;
  for (let i = 0; i < state.pegs.length; i++) {
    if (state.pegs[i].length === 0) continue;
    for (let j = 0; j < state.pegs.length; j++) {
      if (canMove(state, i, j)) acts.push({ from: i, to: j });
    }
  }
  return acts;
}

// Pointless-move filter used by hints: moving a whole uniform peg onto an
// empty peg changes nothing strategic.
function isPointless(state, from, to) {
  if (state.knit) return false;
  const src = state.pegs[from];
  if (state.pegs[to].length !== 0) return false;
  if (pegCapacity(state, from) !== pegCapacity(state, to)) return false;
  if (src.length !== moveCount(state, from, to)) return false;
  for (let i = 1; i < src.length; i++) if (src[i] !== src[0]) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Transitions (immutable)
// ---------------------------------------------------------------------------

export function applyMove(state, from, to) {
  const reason = moveReason(state, from, to);
  if (reason) {
    const rejected = cloneState(state);
    rejected.invalid++;
    rejected.tick++;
    return { state: rejected, ok: false, reason };
  }
  const s = cloneState(state);
  const n = moveCount(state, from, to);
  const group = s.pegs[from].splice(s.pegs[from].length - n, n);
  for (const c of group) s.pegs[to].push(c);
  s.moves++;
  s.tick++;
  const effects = collectStitches(s);
  settle(s);
  return { state: s, ok: true, moved: n, effects };
}

function fitPeg(state, peg, piece) {
  if (!state.capacities && piece.cap !== state.cap) state.capacities = state.pegs.map(() => state.cap);
  if (state.capacities) state.capacities[peg] = piece.cap;
  state.pegs[peg] = piece.loops;
  state.knit.vacant[peg] = false;
}

function collectStitches(state) {
  const { knit } = state;
  const effects = [];
  if (!knit) return effects;
  // A full peg in the wrong order waits on the loom. When its turn comes, it can leave immediately.
  for (;;) {
    const next = knit.order?.[knit.stitched.length];
    const slot = state.pegs.findIndex((peg, i) => occupied(state, i) && peg.length === pegCapacity(state, i)
      && !knit.stitched.includes(peg[0]) && (!knit.order || peg[0] === next) && peg.every((color) => color === peg[0])
      && !state.pegs.some((other, j) => j !== i && other.includes(peg[0]))
      && !knit.rack?.loops.includes(peg[0]) && !knit.feed.some(({ loops }) => loops.includes(peg[0])));
    if (slot < 0) break;
    const color = state.pegs[slot][0], count = state.pegs[slot].length;
    knit.stitched.push(color);
    state.pegs[slot] = [];
    knit.vacant[slot] = true;
    const incoming = knit.feed.shift();
    if (incoming) fitPeg(state, slot, incoming);
    effects.push({ slot, color, count, fed: !!incoming });
  }
  return effects;
}

export function canStorePeg(state, peg) {
  const loops = state.pegs[peg];
  return Number.isInteger(peg) && state.status === 'active' && !!state.knit?.rackEnabled && !state.knit.rack && occupied(state, peg)
    && !!loops?.length && loops.length < pegCapacity(state, peg);
}

export function canMountPeg(state, peg) {
  return Number.isInteger(peg) && state.status === 'active' && !!state.knit?.rack && state.pegs[peg]?.length === 0;
}

export function applyRack(state, action, peg) {
  if (!(action === 'rack-store' ? canStorePeg(state, peg) : action === 'rack-mount' && canMountPeg(state, peg))) {
    return { ok: false, reason: 'rack-unavailable', state };
  }
  const s = cloneState(state);
  if (action === 'rack-store') {
    s.knit.rack = { loops: s.pegs[peg], cap: pegCapacity(s, peg) };
    s.pegs[peg] = [];
    s.knit.vacant[peg] = true;
  } else {
    fitPeg(s, peg, s.knit.rack);
    s.knit.rack = null;
  }
  s.moves++;
  s.tick++;
  settle(s);
  return { ok: true, state: s, effects: [] };
}

/** Rebuild colored runs from the exact inventory. Each cycle can be untangled with one free peg. */
export function applyShuffle(state) {
  if (state.status !== 'active') return { ok: false, reason: 'shuffle-unavailable', state };
  if (state.knit) return shuffleKnit(state);
  if (state.capacities || state.colors < 2 || state.pegs.length <= state.colors || state.cap < 2) {
    return { ok: false, reason: 'shuffle-unavailable', state };
  }
  const counts = Array(state.colors).fill(0);
  for (const peg of state.pegs) for (const color of peg) counts[color]++;
  if (counts.some((count) => count !== state.cap)) return { ok: false, reason: 'shuffle-unavailable', state };
  const seed = fnv1a([state.seed, state.moves, state.shuffles ?? 0, ...state.pegs.map(encodePeg)].join('/'));
  const rng = mulberry32(seed);
  const prior = state.pegs.map(encodePeg).join('|');
  for (let attempt = 0; attempt < 16; attempt++) {
    const colors = permute(counts.map((_n, i) => i), rng);
    const slots = permute(state.pegs.map((_p, i) => i), rng);
    const pegs = state.pegs.map(() => []);
    const swap = 1 + Math.floor(rng() * (state.cap - 1));
    const pairStart = colors.length % 2 === 0 ? 0 : 3;
    for (let i = 0; i < colors.length; i++) {
      const neighbor = i < pairStart ? (i + 1) % pairStart : pairStart + ((i - pairStart) ^ 1);
      pegs[slots[i]] = Array(state.cap - swap).fill(colors[i]).concat(Array(swap).fill(colors[neighbor]));
    }
    if (pegs.map(encodePeg).join('|') === prior) continue;
    const s = cloneState(state);
    s.pegs = pegs;
    s.shuffles = (s.shuffles ?? 0) + 1;
    s.tick++;
    return { ok: true, state: s, effects: [] };
  }
  return { ok: false, reason: 'shuffle-unavailable', state };
}
function shuffleKnit(state) {
  const inventory = state.pegs.flat();
  if (new Set(inventory).size < 2) return { ok: false, reason: 'shuffle-unavailable', state };
  const rng = mulberry32(fnv1a([hashState(state), ...inventory].join('/')));
  const original = knitKey(state);
  for (let i = 0; i < 8; i++) {
    const s = cloneState(state);
    const mixed = permute(inventory.slice(), rng);
    s.pegs = s.pegs.map((peg) => mixed.splice(0, peg.length));
    if (knitKey(s) === original || !solveKnit(s, 320)) continue;
    s.shuffles = (s.shuffles ?? 0) + 1;
    s.tick++;
    return { ok: true, state: s, effects: [] };
  }
  return { ok: false, reason: 'shuffle-unavailable', state };
}
function permute(values, rng) {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}

function settle(s) {
  const t = terminalReason(s);
  if (t) { s.status = t === 'solved' ? 'won' : 'lost'; s.terminal = t; }
}

export function applyInvalid(state) {
  const s = cloneState(state);
  s.invalid++;
  s.tick++;
  return s;
}

// Terminal-state reason: 'solved' | 'move-limit' | null.
export function terminalReason(state) {
  if (state.knit) return state.knit.stitched.length === state.colors && !state.knit.feed.length && !state.knit.rack
    && state.pegs.every((peg) => peg.length === 0) ? 'solved' : checkLimit(state);
  for (const p of state.pegs) {
    if (p.length === 0) continue;
    for (let i = 1; i < p.length; i++) if (p[i] !== p[0]) return checkLimit(state);
  }
  return 'solved';
}
function checkLimit(state) {
  if (state.moveLimit != null && state.moves >= state.moveLimit) return 'move-limit';
  return null;
}

export function isTerminal(state) { return state.status !== 'active'; }

// ---------------------------------------------------------------------------
// Scoring — integer components; formatting is presentation-only.
// Tie order (handled by leaderboard compare): completion, fewer invalid,
// lower elapsed time, stable session id.
// ---------------------------------------------------------------------------

export function scoreComponents(state, par, elapsedMs) {
  const solved = state.status === 'won';
  const uniform = state.knit?.stitched.length ?? state.pegs.filter((p) => p.length > 1 && p.every((c) => c === p[0])).length;
  const completion = solved ? 1000 : uniform * 100;
  const p = par > 0 ? par : 1;
  const efficiency = solved ? Math.max(0, (Math.ceil(p * 1.5) - state.moves)) * 25 : 0;
  const mastery = solved && state.undos === 0 && !state.shuffles ? 250 : 0;
  const invalidPenalty = -15 * state.invalid;
  const total = Math.max(0, completion + efficiency + mastery + invalidPenalty);
  return { completion, efficiency, mastery, invalidPenalty, total, solved, moves: state.moves, par, elapsedMs: elapsedMs | 0 };
}

export function compareResults(a, b) {
  // Returns negative when a ranks above b.
  if (b.total !== a.total) return b.total - a.total;
  if (!!b.solved !== !!a.solved) return (b.solved ? 1 : 0) - (a.solved ? 1 : 0);
  if (a.invalid !== b.invalid) return a.invalid - b.invalid;
  if (a.elapsedMs !== b.elapsedMs) return a.elapsedMs - b.elapsedMs;
  return String(a.sessionId || '').localeCompare(String(b.sessionId || ''));
}

// ---------------------------------------------------------------------------
// Hashing / serialization (replay envelope support)
// ---------------------------------------------------------------------------

export function hashState(state) {
  let h = 2166136261 >>> 0;
  const mix = (v) => { h ^= v & 0xff; h = Math.imul(h, 16777619); };
  mix(state.cap); mix(state.colors); mix(state.moves); mix(state.invalid);
  if (state.capacities) { mix(73); for (const cap of state.capacities) mix(cap); }
  for (const p of state.pegs) { mix(59); for (const c of p) mix(c + 1); }
  if (state.shuffles) { mix(95); mix(state.shuffles); }
  if (state.knit) {
    const { stitched, order, feed, rack, rackEnabled, vacant } = state.knit;
    const meta = JSON.stringify([stitched, order, feed, rack, rackEnabled, vacant]);
    mix(89); for (let i = 0; i < meta.length; i++) mix(meta.charCodeAt(i));
  }
  return h >>> 0;
}

export function serialize(state) {
  return JSON.parse(JSON.stringify(state));
}

export function deserialize(obj) {
  if (!obj || !Array.isArray(obj.pegs)) throw new Error('bad snapshot');
  return cloneState(obj);
}

// ---------------------------------------------------------------------------
// Board generation + offline validation (solvability, par, no soft lock)
// ---------------------------------------------------------------------------

function encodePeg(p) { return p.join(','); }

function canonicalKey(pegs, capacities) {
  const keys = capacities ? pegs.map((peg, i) => `${capacities[i]}:${encodePeg(peg)}`) : pegs.map(encodePeg);
  return keys.sort().join('|');
}

function isUniformSet(pegs) {
  for (const p of pegs) {
    for (let i = 1; i < p.length; i++) if (p[i] !== p[0]) return false;
  }
  return true;
}

// Breadth-first solver over canonicalized boards. Returns the shortest move
// count to a solved board, or null when unsolvable within the budget.
export function solve(startPegs, cap, budget) {
  const maxStates = budget || 300000;
  const capacities = Array.isArray(cap) ? cap : undefined;
  const maxCap = capacities ? Math.max(...capacities) : cap;
  const start = startPegs.map((p) => p.slice());
  if (isUniformSet(start)) return 0;
  const seen = new Set([canonicalKey(start, capacities)]);
  let frontier = [start];
  let depth = 0;
  let explored = 1;
  while (frontier.length > 0) {
    depth++;
    const next = [];
    for (const pegs of frontier) {
      const st = { pegs, cap: maxCap, capacities, status: 'active' };
      for (let i = 0; i < pegs.length; i++) {
        if (pegs[i].length === 0) continue;
        const g = topGroup(st, i);
        for (let j = 0; j < pegs.length; j++) {
          const free = pegCapacity(st, j) - pegs[j].length;
          if (i === j || free <= 0) continue;
          if (pegs[j].length > 0 && pegs[j][pegs[j].length - 1] !== g.color) continue;
          if (isPointless(st, i, j)) continue;
          const n = Math.min(g.size, free);
          const np = pegs.map((p) => p.slice());
          const grp = np[i].splice(np[i].length - n, n);
          for (const c of grp) np[j].push(c);
          const key = canonicalKey(np, capacities);
          if (seen.has(key)) continue;
          if (isUniformSet(np)) return depth;
          seen.add(key);
          next.push(np);
          if (++explored > maxStates) return null;
        }
      }
    }
    frontier = next;
  }
  return null;
}

function knitKey(state) {
  const { stitched, feed, rack, vacant } = state.knit;
  const slots = state.pegs.map((p, i) => `${pegCapacity(state, i)}:${+vacant[i]}:${encodePeg(p)}`).sort();
  return JSON.stringify([slots, state.knit.order ? stitched : stitched.slice().sort(), feed, rack]);
}

/** Search the same transitions that play uses, including returns from the side rack. */
export function solveKnit(state, budget = 12000) {
  if (state.status === 'won') return { moves: 0, first: null };
  const seen = new Set([knitKey(state)]);
  const queue = [{ state, moves: 0, first: null }];
  for (let i = 0; i < queue.length && seen.size <= budget; i++) {
    const node = queue[i];
    const actions = legalActions(node.state).map(({ from, to }) => ({ type: 'move', from, to }));
    for (let peg = 0; peg < node.state.pegs.length; peg++) {
      if (canStorePeg(node.state, peg)) actions.push({ type: 'rack-store', peg });
      if (canMountPeg(node.state, peg)) actions.push({ type: 'rack-mount', peg });
    }
    for (const action of actions) {
      const result = action.type === 'move' ? applyMove(node.state, action.from, action.to) : applyRack(node.state, action.type, action.peg);
      const next = result.state;
      const first = node.first || action;
      if (next.status === 'won') return { moves: node.moves + 1, first };
      if (next.status !== 'active') continue;
      const key = knitKey(next);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ state: next, moves: node.moves + 1, first });
    }
  }
  return null;
}

// Deterministically generate a solvable, not-already-solved board.
// Tries candidate scramble streams derived from the seed until validation passes.
export function generateBoard(seed, colors, cap, emptyPegs) {
  const pegCount = colors + emptyPegs;
  for (let attempt = 0; attempt < 64; attempt++) {
    const rng = mulberry32((seed ^ Math.imul(attempt + 1, 0x9e3779b9)) >>> 0);
    const loops = [];
    for (let c = 0; c < colors; c++) for (let k = 0; k < cap; k++) loops.push(c);
    for (let i = loops.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = loops[i]; loops[i] = loops[j]; loops[j] = t;
    }
    const pegs = Array.from({ length: pegCount }, () => []);
    // Deal loops across the non-empty pegs, respecting capacity.
    const fillable = pegCount - emptyPegs;
    let idx = 0;
    for (let p = 0; p < fillable; p++) {
      while (pegs[p].length < cap && idx < loops.length) pegs[p].push(loops[idx++]);
    }
    if (isUniformSet(pegs)) continue; // already solved — not a puzzle
    const par = solve(pegs, cap);
    if (par == null) continue; // failed validation: unsolvable or unbounded
    if (par < Math.max(2, colors)) continue; // too trivial
    return { pegs, par };
  }
  // Defensive fallback: near-solved board is always valid.
  const pegs = Array.from({ length: pegCount }, () => []);
  for (let c = 0; c < colors; c++) for (let k = 0; k < cap; k++) pegs[c % (pegCount - emptyPegs)].push(c);
  const t = pegs[0].pop(); pegs[1].push(t);
  return { pegs, par: solve(pegs, cap) || 4 };
}

// ---------------------------------------------------------------------------
// Hint — uses the same legal-action API as play.
// ---------------------------------------------------------------------------

export function hint(state) {
  if (state.knit) return solveKnit(state, 1600)?.first ?? null;
  const acts = legalActions(state).filter((a) => !isPointless(state, a.from, a.to));
  if (acts.length === 0) return null;
  let best = null;
  let bestScore = -Infinity;
  for (const a of acts) {
    const { state: s } = applyMove(state, a.from, a.to);
    let sc = 0;
    for (const p of s.pegs) {
      if (p.length > 1 && p.every((c) => c === p[0])) sc += 10; // completed/uniform peg
      if (p.length === 0) sc += 2; // freed peg
    }
    const dst = state.pegs[a.to];
    if (dst.length > 0) sc += 4; // stacking onto a match
    if (dst.length > 0 && dst.every((c) => c === dst[0]) && dst.length + moveCount(state, a.from, a.to) === pegCapacity(state, a.to)) sc += 12;
    if (sc > bestScore) { bestScore = sc; best = a; }
  }
  return best;
}

export default {
  RULES_VERSION, CAP_DEFAULT, mulberry32, fnv1a, createState, cloneState, pegCapacity,
  topGroup, moveReason, canMove, moveCount, legalActions, applyMove, applyInvalid,
  terminalReason, isTerminal, scoreComponents, compareResults,
  hashState, serialize, deserialize, solve, generateBoard, hint,
};
