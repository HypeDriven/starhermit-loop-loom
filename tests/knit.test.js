import test from 'node:test';
import assert from 'node:assert/strict';
import { getKnitIntro, getKnitLayout, knitCount, getPractice, validateContent } from '../src/content.js';
import { hashState, solve, solveKnit } from '../src/rules.js';
import { Session, validateReplay } from '../src/session.js';

const play = (s, type, args) => s.applyCommand({ type, id: 'k' + s.commands.length, ...args });
const move = (s, from, to) => play(s, 'move', { from, to });

test('a waiting full peg stitches in order and Undo restores both its feed and vacant sockets', () => {
  const record = getKnitIntro(2);
  const s = new Session(record, { mode: 'knit' });
  assert.ok(move(s, 0, 2).ok);
  assert.ok(move(s, 1, 0).ok);
  assert.deepEqual(s.state.pegs[0], [0, 0, 0]);
  assert.deepEqual(s.state.knit.stitched, []);
  const before = s.snapshot();
  const both = move(s, 1, 2);
  assert.deepEqual(both.effects.map(({ color, fed }) => [color, fed]), [[1, true], [0, true]]);
  assert.deepEqual(s.state.pegs[2], [2, 3, 3]);
  assert.deepEqual(s.state.pegs[0], [3, 2, 2]);
  assert.ok(play(s, 'undo').ok);
  assert.equal(hashState(s.state), hashState(before.state));
  assert.equal(s.state.knit.feed.length, 2);
  assert.deepEqual(s.state.pegs[0], [0, 0, 0]);
  while (s.status === 'active') {
    const next = solveKnit(s.state)?.first;
    assert.ok(next && play(s, next.type, next).ok);
  }
  assert.deepEqual(s.state.knit.stitched, [1, 0, 3, 2]);
  assert.equal(s.status, 'won');
  assert.ok(validateReplay(s.replayEnvelope(), record).ok);
});

test('partial pegs can be restored from the rack entirely or remounted into a different socket', () => {
  const record = getKnitIntro(1);
  let s = new Session(record, { mode: 'knit' });
  assert.equal(play(s, 'rack-store', { peg: 0 }).ok, false);
  move(s, 0, 2);
  assert.ok(play(s, 'rack-store', { peg: 0 }).ok);
  s = Session.restore(s.snapshot());
  assert.deepEqual(s.state.knit.rack, { loops: [0], cap: 3 });
  assert.equal(s.state.knit.vacant[0], true);
  assert.equal(play(s, 'rack-mount', { peg: 1 }).ok, false);
  assert.ok(play(s, 'rack-mount', { peg: 3 }).ok);
  assert.deepEqual(s.state.pegs[3], [0]);
  assert.equal(s.state.knit.rack, null);
  assert.ok(play(s, 'undo').ok);
  assert.deepEqual(s.state.knit.rack, { loops: [0], cap: 3 });
  assert.deepEqual(s.state.pegs[3], []);
});

test('Practice shuffle preserves the exact inventory, gives a solvable layout and can be undone', () => {
  for (const difficulty of [1, 5, 10]) {
    const record = getPractice(difficulty, 1534);
    const s = new Session(record, { mode: 'practice' });
    const before = s.state.pegs;
    assert.ok(play(s, 'shuffle').ok);
    assert.notDeepEqual(s.state.pegs, before);
    assert.deepEqual(s.state.pegs.flat().sort(), before.flat().sort());
    assert.ok(solve(s.state.pegs, s.state.cap) > 0);
    assert.ok(play(s, 'undo').ok);
    assert.deepEqual(s.state.pegs, before);
    assert.equal(play(new Session(record, { mode: 'daily' }), 'shuffle').ok, false);
  }
});

test('all 240 collection layouts are distinct and solvable with the recorded par', () => {
  assert.equal(knitCount, 240);
  const seen = new Set();
  for (let i = 0; i < knitCount; i++) {
    const layout = getKnitLayout(i);
    const report = validateContent(layout);
    assert.equal(report.ok, true, layout.id + ': ' + report.errors.join(', '));
    assert.equal(report.par, layout.par);
    seen.add(JSON.stringify([layout.cap, layout.pegs, layout.knit.feed, layout.knit.order, layout.knit.rack]));
  }
  assert.equal(seen.size, knitCount);
});
