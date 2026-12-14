import { writeFileSync } from 'node:fs';
import { createState, fnv1a, mulberry32, solveKnit } from '../src/rules.js';

const GROUP_SIZE = 24;
// Active colors, waiting colors, peg capacity, ordered stitches, side rack, minimum solution.
const PROFILES = [
  [3, 0, 3, false, false, 4], [3, 0, 4, false, false, 5],
  [3, 0, 3, true, false, 5], [3, 0, 4, true, true, 6],
  [3, 2, 3, false, false, 6], [3, 2, 3, true, true, 7],
  [4, 0, 3, false, true, 6], [4, 0, 4, true, false, 7],
  [4, 2, 3, false, true, 8], [4, 2, 3, true, true, 8],
];
const decks = [];
const boards = new Set();
function shuffle(array, rng) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}
function groups(colors, cap, rng) {
  const loops = shuffle(colors.flatMap((color) => Array(cap).fill(color)), rng);
  return colors.map((_c, i) => loops.slice(i * cap, (i + 1) * cap));
}

for (const [chapter, [active, incoming, cap, ordered, rack, minimum]] of PROFILES.entries()) {
  let added = 0;
  for (let trial = 0; trial < 7000 && added < GROUP_SIZE; trial++) {
    const seed = fnv1a('knit/1/' + chapter + '/' + trial);
    const rng = mulberry32(seed);
    const colors = active + incoming;
    const placed = Array.from({ length: active }, (_, i) => i);
    const waiting = Array.from({ length: incoming }, (_, i) => active + i);
    const supply = groups(waiting, cap, rng);
    const pegs = groups(placed, cap, rng);
    if ([...pegs, ...supply].some((peg) => peg.every((color) => color === peg[0]))) continue;
    const order = ordered ? [...shuffle(placed.slice(), rng), ...shuffle(waiting.slice(), rng)] : null;
    // Skip repeated slot arrangements within the same mechanical profile.
    const key = JSON.stringify([cap, pegs.map((p) => p.join('')).sort(), supply, order, rack]);
    if (boards.has(key)) continue;
    pegs.push([], []);
    const feed = supply.map((loops) => ({ loops, cap }));
    const state = createState({ pegs, cap, colors, seed, knit: { order, feed, rack } });
    const solved = solveKnit(state, 4800);
    if (!solved || solved.moves < minimum) continue;
    boards.add(key);
    decks.push([cap, colors, pegs.map((p) => p.join('')), supply.map((p) => p.join('')), order, rack, solved.moves]);
    added++;
  }
  console.log('Chapter', chapter + 1, added, 'solvable layouts');
  if (added < GROUP_SIZE) throw Error('Chapter did not meet its layout quota');
}

const output = '// Fixed layouts produced by tools/author-knit.mjs.\nexport const KNIT_LAYOUTS = [\n'
  + decks.map((entry) => '  ' + JSON.stringify(entry)).join(',\n') + ',\n];\n';
writeFileSync(new URL('../src/knit-layouts.js', import.meta.url), output);
