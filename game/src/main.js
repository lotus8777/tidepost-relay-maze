// ============================================================================
// Tidepost Relay — an offline browser maze about an owl postmaster.
// Collect 3 stamps in each harbour, then slip through the red EXIT gate.
// The whole chart is always on screen: no camera ever hides the exit, and
// the ink route + filling minimap show exactly where you have been.
//
// Systems in this file, in order:
//   1. seeded RNG            5. tide gates        9.  input (keys/mouse/touch)
//   2. maze generation       6. patrol crabs      10. audio (WebAudio synth)
//   3. pathfinding (BFS)     7. checkpoints etc.  11. rendering (chart + HUD)
//   4. level definitions     8. scoring / flow    12. deterministic shot states
// No network, no assets: every sprite is drawn with canvas paths.
// ============================================================================

'use strict';

// ---------------------------------------------------------------------------
// 1. Seeded RNG (mulberry32) — same seed, same harbour, every run.
// ---------------------------------------------------------------------------
function makeRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const keyOf = (x, y) => x + ',' + y;
const edgeKey = (ax, ay, bx, by) =>
  (ax < bx || (ax === bx && ay < by)) ? `${ax},${ay}|${bx},${by}` : `${bx},${by}|${ax},${ay}`;

// ---------------------------------------------------------------------------
// 2. Maze generation — recursive backtracker, then "braided" by knocking
//    extra walls down so the chart has loops (room to dodge crabs and to
//    route around a closed tide gate instead of being hard-blocked).
// ---------------------------------------------------------------------------
const DIRS = [
  { dx: 0, dy: -1, name: 'up' },
  { dx: 1, dy: 0, name: 'right' },
  { dx: 0, dy: 1, name: 'down' },
  { dx: -1, dy: 0, name: 'left' },
];
const OPPOSITE = [2, 3, 0, 1];

function generateMaze(cols, rows, rng, braid) {
  const cells = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      cells.push({ x, y, walls: [true, true, true, true], seen: false });
    }
  }
  const at = (x, y) => (x < 0 || y < 0 || x >= cols || y >= rows) ? null : cells[y * cols + x];
  const stack = [at(0, rows - 1)];
  stack[0].seen = true;
  while (stack.length) {
    const cur = stack[stack.length - 1];
    const options = [];
    for (let d = 0; d < 4; d++) {
      const n = at(cur.x + DIRS[d].dx, cur.y + DIRS[d].dy);
      if (n && !n.seen) options.push([d, n]);
    }
    if (!options.length) { stack.pop(); continue; }
    const [d, next] = options[Math.floor(rng() * options.length)];
    cur.walls[d] = false;
    next.walls[OPPOSITE[d]] = false;
    next.seen = true;
    stack.push(next);
  }
  // Braid: remove a share of remaining interior walls to create loops.
  for (const c of cells) {
    for (const d of [1, 2]) {
      const n = at(c.x + DIRS[d].dx, c.y + DIRS[d].dy);
      if (n && c.walls[d] && rng() < braid) {
        c.walls[d] = false;
        n.walls[OPPOSITE[d]] = false;
      }
    }
  }
  return { cols, rows, cells, at };
}

// ---------------------------------------------------------------------------
// 3. Pathfinding — BFS over open passages. `blockedEdges` lets tide gates
//    (and the locked EXIT) be treated as closed for a given query.
// ---------------------------------------------------------------------------
function bfsDistances(maze, sx, sy, blockedEdges) {
  const dist = new Map([[keyOf(sx, sy), 0]]);
  const prev = new Map();
  const queue = [[sx, sy]];
  while (queue.length) {
    const [x, y] = queue.shift();
    const cell = maze.at(x, y);
    for (let d = 0; d < 4; d++) {
      if (cell.walls[d]) continue;
      const nx = x + DIRS[d].dx, ny = y + DIRS[d].dy;
      if (blockedEdges && blockedEdges.has(edgeKey(x, y, nx, ny))) continue;
      const k = keyOf(nx, ny);
      if (dist.has(k)) continue;
      dist.set(k, dist.get(keyOf(x, y)) + 1);
      prev.set(k, [x, y]);
      queue.push([nx, ny]);
    }
  }
  return { dist, prev };
}

function findPath(maze, sx, sy, tx, ty, blockedEdges) {
  if (sx === tx && sy === ty) return [];
  const { dist, prev } = bfsDistances(maze, sx, sy, blockedEdges);
  if (!dist.has(keyOf(tx, ty))) return null;
  const path = [];
  let cur = [tx, ty];
  while (!(cur[0] === sx && cur[1] === sy)) {
    path.unshift({ x: cur[0], y: cur[1] });
    cur = prev.get(keyOf(cur[0], cur[1]));
  }
  return path;
}

// Pick spread-out cells: far from `avoid` points and from each other, so
// stamps / shells / buoys reward exploring different corners of the chart.
function pickSpreadCells(maze, rng, count, avoid, minGap) {
  const chosen = [];
  const scored = maze.cells
    .map((c) => ({ c, jitter: rng() }))
    .sort((a, b) => b.jitter - a.jitter)
    .map((s) => s.c);
  for (const c of scored) {
    if (chosen.length >= count) break;
    const far = (p, gap) => Math.abs(p.x - c.x) + Math.abs(p.y - c.y) >= gap;
    if (!avoid.every((p) => far(p, minGap))) continue;
    if (!chosen.every((p) => far(p, minGap))) continue;
    chosen.push({ x: c.x, y: c.y });
  }
  // Relax the gap if the chart was too small to satisfy it.
  for (const c of scored) {
    if (chosen.length >= count) break;
    if (avoid.some((p) => p.x === c.x && p.y === c.y)) continue;
    if (chosen.some((p) => p.x === c.x && p.y === c.y)) continue;
    chosen.push({ x: c.x, y: c.y });
  }
  return chosen;
}

// ---------------------------------------------------------------------------
// 4. Level definitions — five harbours, each adding one new idea.
// ---------------------------------------------------------------------------
const LEVELS = [
  { name: '1 · Gullwick Pier',   cols: 13, rows: 9,  braid: 0.30, gates: 0, crabs: 0, buoys: 0, mailboxes: 1, shells: 4, par: 55 },
  { name: '2 · Coral Customs',   cols: 15, rows: 10, braid: 0.28, gates: 1, crabs: 1, buoys: 0, mailboxes: 1, shells: 5, par: 75 },
  { name: '3 · Kelpmarket',      cols: 17, rows: 11, braid: 0.26, gates: 2, crabs: 1, buoys: 1, mailboxes: 2, shells: 6, par: 95 },
  { name: '4 · Stormlight Yard', cols: 19, rows: 12, braid: 0.24, gates: 2, crabs: 2, buoys: 1, mailboxes: 2, shells: 7, par: 115 },
  { name: '5 · The Last Lighthouse', cols: 21, rows: 13, braid: 0.22, gates: 3, crabs: 3, buoys: 1, mailboxes: 3, shells: 8, par: 140 },
];
const STAMPS_PER_LEVEL = 3;
const TIDE_PERIOD = 6.4;      // seconds per open+closed tide cycle
const TIDE_OPEN = 3.9;        // seconds of each cycle the gate is open
const CRAB_TIME_PENALTY = 8;  // seconds added when a crab catches you

// ---------------------------------------------------------------------------
// 5–7. World building: tide gates, patrol crabs, checkpoints, buoys, loot.
//      Gates are only placed on passages whose removal keeps the chart
//      connected, so a closed gate is a timing puzzle, never a dead end.
// ---------------------------------------------------------------------------
function buildLevel(levelIndex, seed) {
  const def = LEVELS[levelIndex];
  const rng = makeRng(seed * 7919 + levelIndex * 104729 + 17);
  const maze = generateMaze(def.cols, def.rows, rng, def.braid);
  const start = { x: 0, y: def.rows - 1 };
  const { dist } = bfsDistances(maze, start.x, start.y, null);
  // EXIT: the farthest cell from the start — worth the walk, always visible.
  let exit = start, best = -1;
  for (const c of maze.cells) {
    const d = dist.get(keyOf(c.x, c.y)) || 0;
    if (d > best) { best = d; exit = { x: c.x, y: c.y }; }
  }
  const taken = [start, exit];
  const stamps = pickSpreadCells(maze, rng, STAMPS_PER_LEVEL, taken, 5)
    .map((p, i) => ({ ...p, taken: false, hue: i }));
  taken.push(...stamps);
  const mailboxes = pickSpreadCells(maze, rng, def.mailboxes, taken, 4)
    .map((p) => ({ ...p, lit: false }));
  taken.push(...mailboxes);
  const shells = pickSpreadCells(maze, rng, def.shells, taken, 2)
    .map((p) => ({ ...p, taken: false }));
  taken.push(...shells);
  let buoys = [];
  if (def.buoys) {
    buoys = pickSpreadCells(maze, rng, 2, taken, 8).map((p, i) => ({ ...p, pair: 1 - i }));
    taken.push(...buoys);
  }
  // Tide gates on non-bridge passages, away from the start cell.
  const gates = [];
  const passages = [];
  for (const c of maze.cells) {
    for (const d of [1, 2]) {
      if (c.walls[d]) continue;
      passages.push({ ax: c.x, ay: c.y, bx: c.x + DIRS[d].dx, by: c.y + DIRS[d].dy });
    }
  }
  passages.sort(() => rng() - 0.5);
  for (const p of passages) {
    if (gates.length >= def.gates) break;
    if (Math.abs(p.ax - start.x) + Math.abs(p.ay - start.y) < 4) continue;
    const blocked = new Set(gates.map((g) => edgeKey(g.ax, g.ay, g.bx, g.by)));
    blocked.add(edgeKey(p.ax, p.ay, p.bx, p.by));
    const reach = bfsDistances(maze, start.x, start.y, blocked).dist;
    if (reach.size < maze.cells.length) continue; // would strand a corner
    gates.push({ ...p, phase: rng() * TIDE_PERIOD });
  }
  // Patrol crabs: each walks a fixed BFS route between two distant cells.
  const crabs = [];
  for (let i = 0; i < def.crabs; i++) {
    const [a, b] = pickSpreadCells(maze, rng, 2, [start, ...taken.slice(0, 2)], 7);
    if (!a || !b) continue;
    const route = [{ x: a.x, y: a.y }, ...(findPath(maze, a.x, a.y, b.x, b.y, null) || [])];
    if (route.length < 5) continue;
    crabs.push({ route, seg: Math.floor(rng() * (route.length - 1)), t: rng(), dir: 1, x: a.x, y: a.y, speed: 0.85 + levelIndex * 0.12 });
  }
  return { def, maze, start, exit, stamps, mailboxes, shells, buoys, gates, crabs };
}

function gateOpenAt(gate, time) {
  return ((time + gate.phase) % TIDE_PERIOD) < TIDE_OPEN;
}
function gateSecondsToChange(gate, time) {
  const t = (time + gate.phase) % TIDE_PERIOD;
  return t < TIDE_OPEN ? TIDE_OPEN - t : TIDE_PERIOD - t;
}

// ---------------------------------------------------------------------------
// 8. Game state, scoring and flow.
// ---------------------------------------------------------------------------
const params = new URLSearchParams(location.search);
const seed = Number(params.get('seed') || 7) || 7;
const shotName = params.get('shot');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const G = {
  levelIndex: 0,
  world: null,
  player: { x: 0, y: 0, cx: 0, cy: 0, face: 1, queue: [], invuln: 0, buoyCd: 0 },
  checkpoint: null,
  explored: new Set(),
  trail: [],           // ink route: every cell centre walked, in order
  signposts: [],
  stampsGot: 0,
  time: 0, steps: 0, score: 0, shellsGot: 0, crabHits: 0,
  totalScore: 0, totalTime: 0,
  mode: 'play',        // play | paused | help | levelDone | gameDone
  message: '', messageUntil: 0,
  muted: false, sprint: false, frozen: false,
  keys: new Set(),
  lastAnnounced: '',
};

function announce(text) {
  if (text === G.lastAnnounced) return;
  G.lastAnnounced = text;
  const el = document.getElementById('live');
  if (el) el.textContent = text;
}
function say(text, seconds = 2.6) {
  G.message = text;
  G.messageUntil = performance.now() / 1000 + seconds;
  announce(text);
}

function startLevel(index, keepTotals = true) {
  G.levelIndex = index;
  G.world = buildLevel(index, seed);
  const s = G.world.start;
  G.player = { x: s.x, y: s.y, cx: s.x, cy: s.y, face: 1, queue: [], invuln: 0, buoyCd: 0 };
  G.checkpoint = { ...s };
  G.explored = new Set();
  G.trail = [{ x: s.x, y: s.y }];
  G.signposts = [];
  G.stampsGot = 0;
  G.time = 0; G.steps = 0; G.score = 0; G.shellsGot = 0; G.crabHits = 0;
  if (!keepTotals) { G.totalScore = 0; G.totalTime = 0; }
  G.mode = 'play';
  markExplored(s.x, s.y);
  say(`${G.world.def.name} — collect 3 stamps, then reach the red EXIT.`, 3.4);
}

function markExplored(cx, cy) {
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const c = G.world.maze.at(cx + dx, cy + dy);
      if (c) G.explored.add(keyOf(c.x, c.y));
    }
  }
}
function mapPercent() {
  return Math.round((100 * G.explored.size) / G.world.maze.cells.length);
}
function exitOpen() { return G.stampsGot >= STAMPS_PER_LEVEL; }

function finishLevel() {
  const parBonus = Math.max(0, Math.round((G.world.def.par - G.time) * 5));
  const mapBonus = mapPercent() * 2;
  G.score += 500 + parBonus + mapBonus;
  G.totalScore += G.score;
  G.totalTime += G.time;
  G.mode = G.levelIndex >= LEVELS.length - 1 ? 'gameDone' : 'levelDone';
  AudioKit.win();
  say(G.mode === 'gameDone'
    ? `All five harbours delivered! Total score ${G.totalScore}.`
    : `Delivered! Score ${G.score}. Press Enter for the next harbour.`, 6);
}

// What happens when the owl enters a new cell: pickups, checkpoints,
// buoys, and the EXIT itself. Colour is always paired with an icon/word.
function onEnterCell(cx, cy) {
  const w = G.world;
  G.steps++;
  G.trail.push({ x: cx, y: cy });
  markExplored(cx, cy);
  for (const st of w.stamps) {
    if (!st.taken && st.x === cx && st.y === cy) {
      st.taken = true;
      G.stampsGot++;
      G.score += 300;
      AudioKit.stamp(G.stampsGot);
      say(exitOpen()
        ? 'Third stamp! The red EXIT gate is OPEN — fly for it!'
        : `Stamp ${G.stampsGot} of 3 collected. ${3 - G.stampsGot} to go.`);
    }
  }
  for (const sh of w.shells) {
    if (!sh.taken && sh.x === cx && sh.y === cy) {
      sh.taken = true; G.shellsGot++; G.score += 150;
      AudioKit.shell();
      say('Golden shell +150.');
    }
  }
  for (const mb of w.mailboxes) {
    if (mb.x === cx && mb.y === cy && (G.checkpoint.x !== cx || G.checkpoint.y !== cy)) {
      G.checkpoint = { x: cx, y: cy };
      if (!mb.lit) { mb.lit = true; G.score += 50; }
      AudioKit.mailbox();
      say('Mailbox checkpoint set — crabs will send you back here.');
    }
  }
  for (const b of w.buoys) {
    if (b.x === cx && b.y === cy && G.player.buoyCd <= 0) {
      const other = w.buoys[b.pair];
      G.player.x = G.player.cx = other.x;
      G.player.y = G.player.cy = other.y;
      G.player.queue = [];
      G.player.buoyCd = 2.5;
      G.trail.push(null, { x: other.x, y: other.y });
      markExplored(other.x, other.y);
      AudioKit.buoy();
      say('Buoy hop! The paired buoy spat you out across the harbour.');
    }
  }
  if (cx === w.exit.x && cy === w.exit.y) {
    if (exitOpen()) finishLevel();
    else say(`EXIT is locked — ${3 - G.stampsGot} stamp(s) still missing.`);
  }
}

// ---------------------------------------------------------------------------
// Movement: smooth tile-to-tile gliding. Keyboard queues one step at a
// time; clicking a corridor queues a whole BFS route. A closed tide gate
// simply makes the owl wait at the bars until the tide turns.
// ---------------------------------------------------------------------------
function gateOnEdge(ax, ay, bx, by) {
  return G.world.gates.find((g) => edgeKey(g.ax, g.ay, g.bx, g.by) === edgeKey(ax, ay, bx, by));
}
function canStep(fromX, fromY, d) {
  const cell = G.world.maze.at(fromX, fromY);
  if (!cell || cell.walls[d]) return false;
  return true;
}
function queueStep(d) {
  const p = G.player;
  const tail = p.queue.length ? p.queue[p.queue.length - 1] : { x: p.cx, y: p.cy };
  if (p.queue.length > 2) return;
  const nx = tail.x + DIRS[d].dx, ny = tail.y + DIRS[d].dy;
  if (!canStep(tail.x, tail.y, d)) { AudioKit.bump(); return; }
  p.queue.push({ x: nx, y: ny });
  if (DIRS[d].dx) p.face = DIRS[d].dx;
}
function walkTo(tx, ty) {
  const p = G.player;
  const path = findPath(G.world.maze, p.cx, p.cy, tx, ty, null);
  if (!path) { say('No open water leads there.'); return false; }
  p.queue = path;
  if (path.length) say(`Charting a course — ${path.length} steps.`);
  return true;
}

function updatePlayer(dt) {
  const p = G.player;
  p.invuln = Math.max(0, p.invuln - dt);
  p.buoyCd = Math.max(0, p.buoyCd - dt);
  // Held keys keep feeding steps so holding a direction glides.
  if (!p.queue.length) {
    for (const name of G.keys) {
      const d = DIRS.findIndex((dir) => dir.name === name);
      if (d >= 0 && canStep(p.cx, p.cy, d)) { queueStep(d); break; }
    }
  }
  if (!p.queue.length) return;
  const target = p.queue[0];
  // Wait at a closed tide gate instead of clipping through it.
  const gate = gateOnEdge(p.cx, p.cy, target.x, target.y);
  const atCentre = Math.abs(p.x - p.cx) < 0.02 && Math.abs(p.y - p.cy) < 0.02;
  if (gate && !gateOpenAt(gate, G.time) && atCentre) return;
  const speed = G.sprint ? 7.2 : 4.6; // cells per second
  const dx = target.x - p.x, dy = target.y - p.y;
  const dist = Math.hypot(dx, dy);
  const move = speed * dt;
  if (dx) p.face = Math.sign(dx);
  if (move >= dist) {
    p.x = target.x; p.y = target.y;
    p.cx = target.x; p.cy = target.y;
    p.queue.shift();
    onEnterCell(p.cx, p.cy);
  } else {
    p.x += (dx / dist) * move;
    p.y += (dy / dist) * move;
  }
}

// Patrol crabs ping-pong along their route; a catch costs time and sends
// the owl back to the last mailbox (never to the very start, unless that
// is where the last mailbox was).
function updateCrabs(dt) {
  const p = G.player;
  for (const crab of G.world.crabs) {
    crab.t += (dt * crab.speed * crab.dir);
    while (crab.t > 1 || crab.t < 0) {
      if (crab.t > 1) { crab.t -= 1; crab.seg++; if (crab.seg >= crab.route.length - 1) { crab.seg = crab.route.length - 2; crab.dir = -1; } }
      if (crab.t < 0) { crab.t += 1; crab.seg--; if (crab.seg < 0) { crab.seg = 0; crab.dir = 1; } }
    }
    const a = crab.route[crab.seg], b = crab.route[crab.seg + 1];
    crab.x = a.x + (b.x - a.x) * crab.t;
    crab.y = a.y + (b.y - a.y) * crab.t;
    if (p.invuln <= 0 && Math.hypot(crab.x - p.x, crab.y - p.y) < 0.45) {
      G.crabHits++;
      G.time += CRAB_TIME_PENALTY;
      G.score = Math.max(0, G.score - 100);
      p.x = p.cx = G.checkpoint.x;
      p.y = p.cy = G.checkpoint.y;
      p.queue = [];
      p.invuln = 2;
      G.trail.push(null, { x: p.cx, y: p.cy });
      AudioKit.crab();
      say(`Crab catch! +${CRAB_TIME_PENALTY}s — back to the mailbox.`);
    }
  }
}

function update(dt) {
  if (G.mode !== 'play' || G.frozen) return;
  G.time += dt;
  updatePlayer(dt);
  updateCrabs(dt);
}

// ---------------------------------------------------------------------------
// 10. Audio — tiny WebAudio synth, no files. M mutes; first key/click
//     unlocks the context (browser autoplay rules).
// ---------------------------------------------------------------------------
const AudioKit = {
  ctx: null,
  unlock() {
    if (!this.ctx) {
      try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { this.ctx = null; }
    }
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
  },
  tone(freq, dur = 0.12, type = 'sine', gain = 0.08, delay = 0) {
    if (G.muted || !this.ctx) return;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = type; osc.frequency.setValueAtTime(freq, t0);
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(this.ctx.destination);
    osc.start(t0); osc.stop(t0 + dur + 0.02);
  },
  bump() { this.tone(140, 0.07, 'triangle', 0.04); },
  stamp(n) { this.tone(660 + n * 110, 0.14, 'triangle', 0.1); this.tone(990 + n * 110, 0.18, 'sine', 0.08, 0.07); },
  shell() { this.tone(1320, 0.1, 'sine', 0.07); this.tone(1760, 0.14, 'sine', 0.06, 0.06); },
  mailbox() { this.tone(520, 0.1, 'square', 0.04); this.tone(780, 0.12, 'square', 0.04, 0.08); },
  buoy() { this.tone(300, 0.22, 'sine', 0.09); this.tone(900, 0.22, 'sine', 0.07, 0.1); },
  crab() { this.tone(220, 0.16, 'sawtooth', 0.06); this.tone(165, 0.2, 'sawtooth', 0.06, 0.1); },
  win() { [523, 659, 784, 1046].forEach((f, i) => this.tone(f, 0.22, 'triangle', 0.1, i * 0.11)); },
};

// ---------------------------------------------------------------------------
// 9. Input — keyboard, mouse click-to-walk, and on-canvas touch buttons.
// ---------------------------------------------------------------------------
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const KEY_DIRS = {
  ArrowUp: 'up', KeyW: 'up', ArrowRight: 'right', KeyD: 'right',
  ArrowDown: 'down', KeyS: 'down', ArrowLeft: 'left', KeyA: 'left',
};

function dropSignpost() {
  const { cx, cy } = G.player;
  if (G.signposts.some((s) => s.x === cx && s.y === cy)) return;
  G.signposts.push({ x: cx, y: cy });
  if (G.signposts.length > 6) G.signposts.shift();
  AudioKit.mailbox();
  say('Signpost planted. Future-you says thanks.');
}

function primaryAction() {
  if (G.mode === 'levelDone') startLevel(G.levelIndex + 1);
  else if (G.mode === 'gameDone') startLevel(0, false);
  else if (G.mode === 'paused' || G.mode === 'help') G.mode = 'play';
}

addEventListener('keydown', (e) => {
  AudioKit.unlock();
  if (KEY_DIRS[e.code]) {
    e.preventDefault();
    if (G.mode === 'play') {
      G.keys.add(KEY_DIRS[e.code]);
      queueStep(DIRS.findIndex((d) => d.name === KEY_DIRS[e.code]));
    }
    return;
  }
  switch (e.code) {
    case 'ShiftLeft': case 'ShiftRight': G.sprint = true; break;
    case 'Space':
      e.preventDefault();
      if (G.mode === 'play') dropSignpost(); else primaryAction();
      break;
    case 'Enter': primaryAction(); break;
    case 'KeyP': G.mode = G.mode === 'paused' ? 'play' : (G.mode === 'play' ? 'paused' : G.mode); break;
    case 'KeyH': G.mode = G.mode === 'help' ? 'play' : 'help'; break;
    case 'KeyM': G.muted = !G.muted; say(G.muted ? 'Sound off.' : 'Sound on.'); break;
    case 'KeyR': startLevel(G.levelIndex); say('Harbour restarted. Fresh chart, same owl.'); break;
    case 'Escape': if (G.mode === 'paused' || G.mode === 'help') G.mode = 'play'; break;
  }
});
addEventListener('keyup', (e) => {
  if (KEY_DIRS[e.code]) G.keys.delete(KEY_DIRS[e.code]);
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') G.sprint = false;
});

// ---------------------------------------------------------------------------
// 11. Rendering — a bright paper sea-chart. Thick navy walls, cream floor,
//     coral/teal accents, and sprites drawn big enough to read at a glance.
//     Layout is fixed at 1280x720: chart left, instrument panel right.
// ---------------------------------------------------------------------------
const W = 1280, H = 720;
const CHART = { x: 22, y: 86, w: 876, h: 612 };
const PANEL = { x: 914, y: 86, w: 344, h: 612 };
const INK = '#173a5e', CORAL = '#e8483f', TEAL = '#0e7c86', GOLD = '#f2a007';
let hitAreas = [];

function cellSize() {
  const m = G.world.maze;
  return Math.min((CHART.w - 36) / m.cols, (CHART.h - 36) / m.rows);
}
function mazeOrigin() {
  const m = G.world.maze, cs = cellSize();
  return { x: CHART.x + (CHART.w - cs * m.cols) / 2, y: CHART.y + (CHART.h - cs * m.rows) / 2, cs };
}
const cellCentre = (cx, cy) => {
  const o = mazeOrigin();
  return { x: o.x + (cx + 0.5) * o.cs, y: o.y + (cy + 0.5) * o.cs, cs: o.cs };
};

function rr(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
function text(str, x, y, size, color = INK, align = 'left', weight = 800) {
  ctx.fillStyle = color;
  ctx.font = `${weight} ${size}px "Trebuchet MS", Verdana, sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(str, x, y);
}
function fmtTime(s) {
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function drawBackdrop(now) {
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, '#1b8ab5'); grad.addColorStop(1, '#0b5578');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);
  // Stylised wave rows drifting on the sea around the chart.
  ctx.strokeStyle = 'rgba(255,255,255,0.20)';
  ctx.lineWidth = 3; ctx.lineCap = 'round';
  const drift = reducedMotion ? 0 : (now * 14) % 56;
  for (let row = 0; row < 13; row++) {
    for (let col = -1; col < 24; col++) {
      const x = col * 56 + (row % 2) * 28 + drift, y = 34 + row * 56;
      ctx.beginPath(); ctx.arc(x, y, 13, Math.PI * 1.08, Math.PI * 1.92); ctx.stroke();
    }
  }
}

function drawTopBar() {
  rr(22, 14, 1236, 60, 16);
  ctx.fillStyle = '#fff6dc'; ctx.fill();
  ctx.lineWidth = 4; ctx.strokeStyle = INK; ctx.stroke();
  // Mini owl badge + title.
  drawOwl(58, 44, 21, 1, 0, true);
  text('TIDEPOST RELAY', 88, 36, 27, INK);
  text('the owl postmaster’s maze', 90, 60, 14, TEAL, 'left', 700);
  // One-line goal pill — the whole game in a sentence, always visible.
  rr(392, 24, 520, 40, 20);
  ctx.fillStyle = exitOpen() ? '#1d9e75' : CORAL; ctx.fill();
  text(exitOpen() ? '★ EXIT OPEN — fly to the red gate!' : 'Collect 3 stamps  →  open the red EXIT',
    652, 45, 20, '#ffffff', 'center');
  const buttons = [
    { id: 'help', label: 'H ?', x: 928 }, { id: 'mute', label: G.muted ? 'M ✕' : 'M ♪', x: 1012 },
    { id: 'pause', label: G.mode === 'paused' ? '▶' : 'P ❚❚', x: 1096 }, { id: 'restart', label: 'R ↻', x: 1180 },
  ];
  for (const b of buttons) {
    rr(b.x, 24, 68, 40, 12);
    ctx.fillStyle = '#ffe3a3'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = INK; ctx.stroke();
    text(b.label, b.x + 34, 45, 17, INK, 'center');
    hitAreas.push({ ...b, y: 24, w: 68, h: 40 });
  }
}

function drawChartPaper() {
  rr(CHART.x, CHART.y, CHART.w, CHART.h, 18);
  ctx.fillStyle = '#ffedb8'; ctx.fill();
  ctx.lineWidth = 5; ctx.strokeStyle = INK; ctx.stroke();
  // Compass rose in the chart corner.
  const cx = CHART.x + CHART.w - 44, cy = CHART.y + 46;
  ctx.save(); ctx.translate(cx, cy);
  for (let i = 0; i < 4; i++) {
    ctx.rotate(Math.PI / 2);
    ctx.beginPath(); ctx.moveTo(0, -26); ctx.lineTo(7, 0); ctx.lineTo(-7, 0); ctx.closePath();
    ctx.fillStyle = i % 2 ? TEAL : CORAL; ctx.fill();
  }
  ctx.restore();
  text('N', cx, cy - 36, 15, INK, 'center');
}

function drawFloorAndWalls() {
  const m = G.world.maze, o = mazeOrigin(), cs = o.cs;
  for (const c of m.cells) {
    const x = o.x + c.x * cs, y = o.y + c.y * cs;
    const explored = G.explored.has(keyOf(c.x, c.y));
    ctx.fillStyle = (c.x + c.y) % 2 ? '#ffe9b0' : '#fff3cf';
    ctx.fillRect(x, y, cs, cs);
    if (explored) { ctx.fillStyle = 'rgba(14,124,134,0.16)'; ctx.fillRect(x, y, cs, cs); }
    ctx.fillStyle = 'rgba(23,58,94,0.14)';
    ctx.beginPath(); ctx.arc(x + cs / 2, y + cs / 2, 2, 0, 7); ctx.fill();
  }
  // Ink route: the dashed line of everywhere the owl has walked.
  if (G.trail.length > 1) {
    ctx.save();
    ctx.strokeStyle = 'rgba(232,72,63,0.75)';
    ctx.lineWidth = Math.max(3, cs * 0.11);
    ctx.setLineDash([cs * 0.28, cs * 0.2]);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    let pen = false;
    for (const p of G.trail) {
      if (!p) { pen = false; continue; }
      const c = cellCentre(p.x, p.y);
      if (!pen) { ctx.moveTo(c.x, c.y); pen = true; } else ctx.lineTo(c.x, c.y);
    }
    ctx.stroke();
    ctx.restore();
  }
  // Walls as thick rounded navy strokes (drawn once per edge).
  ctx.strokeStyle = INK;
  ctx.lineWidth = Math.max(5, cs * 0.17);
  ctx.lineCap = 'round';
  for (const c of m.cells) {
    const x = o.x + c.x * cs, y = o.y + c.y * cs;
    ctx.beginPath();
    if (c.walls[0]) { ctx.moveTo(x, y); ctx.lineTo(x + cs, y); }
    if (c.walls[3]) { ctx.moveTo(x, y); ctx.lineTo(x, y + cs); }
    if (c.x === m.cols - 1 && c.walls[1]) { ctx.moveTo(x + cs, y); ctx.lineTo(x + cs, y + cs); }
    if (c.y === m.rows - 1 && c.walls[2]) { ctx.moveTo(x, y + cs); ctx.lineTo(x + cs, y + cs); }
    ctx.stroke();
  }
}

// --- Sprites (all vector-drawn; icon + colour, never colour alone) ---------
function drawStamp(x, y, s, hue, now) {
  const bob = reducedMotion ? 0 : Math.sin(now * 3 + hue * 2) * s * 0.06;
  ctx.save(); ctx.translate(x, y + bob); ctx.rotate(-0.1 + hue * 0.1);
  ctx.strokeStyle = 'rgba(232,72,63,0.55)'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.arc(0, 0, s * 0.78, 0, 7); ctx.stroke();
  rr(-s * 0.52, -s * 0.62, s * 1.04, s * 1.24, 4);
  ctx.fillStyle = '#ffffff'; ctx.fill();
  ctx.setLineDash([4, 4]); ctx.lineWidth = 3; ctx.strokeStyle = CORAL; ctx.stroke(); ctx.setLineDash([]);
  rr(-s * 0.38, -s * 0.48, s * 0.76, s * 0.96, 3);
  ctx.fillStyle = [CORAL, TEAL, GOLD][hue % 3]; ctx.fill();
  text('★', 0, -s * 0.08, s * 0.62, '#ffffff', 'center');
  text('POST', 0, s * 0.34, s * 0.24, '#ffffff', 'center');
  ctx.restore();
}
function drawShell(x, y, s) {
  ctx.save(); ctx.translate(x, y);
  ctx.fillStyle = '#ffd23f'; ctx.strokeStyle = '#b97a04'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.arc(0, 0, s * 0.46, 0, 7); ctx.fill(); ctx.stroke();
  ctx.beginPath(); ctx.arc(0, 0, s * 0.3, 0.4, 5.2); ctx.stroke();
  ctx.beginPath(); ctx.arc(0, 0, s * 0.16, 1.2, 6); ctx.stroke();
  text('¢', 0, 1, s * 0.4, '#8a5a00', 'center');
  ctx.restore();
}
function drawMailbox(x, y, s, lit) {
  ctx.save(); ctx.translate(x, y);
  ctx.fillStyle = INK; ctx.fillRect(-3, s * 0.1, 6, s * 0.5);
  rr(-s * 0.52, -s * 0.5, s * 1.04, s * 0.66, s * 0.3);
  ctx.fillStyle = lit ? '#1d9e75' : '#2470c2'; ctx.fill();
  ctx.lineWidth = 3.5; ctx.strokeStyle = INK; ctx.stroke();
  ctx.fillStyle = '#ffffff'; ctx.fillRect(-s * 0.3, -s * 0.3, s * 0.6, s * 0.1);
  text('✉', 0, s * 0.02, s * 0.44, '#ffffff', 'center');
  ctx.fillStyle = CORAL;
  ctx.fillRect(s * 0.42, -s * 0.78, 4, s * 0.4);
  ctx.beginPath(); ctx.moveTo(s * 0.42 + 4, -s * 0.78); ctx.lineTo(s * 0.42 + s * 0.34, -s * 0.66);
  ctx.lineTo(s * 0.42 + 4, -s * 0.54); ctx.closePath(); ctx.fill();
  ctx.restore();
}
function drawBuoy(x, y, s, now) {
  const spin = reducedMotion ? 0 : now * 1.6;
  ctx.save(); ctx.translate(x, y);
  for (let i = 0; i < 8; i++) {
    ctx.fillStyle = i % 2 ? '#ffffff' : CORAL;
    ctx.beginPath();
    ctx.arc(0, 0, s * 0.55, spin + (i * Math.PI) / 4, spin + ((i + 1) * Math.PI) / 4);
    ctx.arc(0, 0, s * 0.34, spin + ((i + 1) * Math.PI) / 4, spin + (i * Math.PI) / 4, true);
    ctx.closePath(); ctx.fill();
  }
  ctx.lineWidth = 3; ctx.strokeStyle = INK;
  ctx.beginPath(); ctx.arc(0, 0, s * 0.55, 0, 7); ctx.stroke();
  text('⇄', 0, 1, s * 0.5, TEAL, 'center');
  ctx.restore();
}
function drawTideGate(gate, now) {
  const a = cellCentre(gate.ax, gate.ay), b = cellCentre(gate.bx, gate.by);
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, cs = a.cs;
  const open = gateOpenAt(gate, G.time);
  const remain = gateSecondsToChange(gate, G.time);
  const vertical = gate.ax !== gate.bx; // passage runs left-right
  ctx.save(); ctx.translate(mx, my);
  if (!vertical) ctx.rotate(Math.PI / 2);
  // A sluice across the passage: teal water panel + white wave stripes when
  // shut; the panel drains to a translucent wash when the tide opens it.
  rr(-cs * 0.16, -cs * 0.52, cs * 0.32, cs * 1.04, 7);
  ctx.fillStyle = open ? 'rgba(46,196,182,0.30)' : '#0e7c86'; ctx.fill();
  ctx.lineWidth = 3.5; ctx.strokeStyle = INK; ctx.stroke();
  ctx.strokeStyle = open ? 'rgba(14,124,134,0.6)' : '#bff3ec';
  ctx.lineWidth = 3; ctx.lineCap = 'round';
  for (let i = -1; i <= 1; i++) {
    ctx.beginPath();
    ctx.arc(0, i * cs * 0.32, cs * 0.11, Math.PI * 1.1, Math.PI * 1.9);
    ctx.stroke();
  }
  ctx.fillStyle = GOLD; ctx.strokeStyle = INK; ctx.lineWidth = 2.5;
  for (const side of [-1, 1]) {
    ctx.beginPath(); ctx.arc(0, side * cs * 0.56, 6, 0, 7); ctx.fill(); ctx.stroke();
  }
  ctx.restore();
  // Countdown ring: teal arc = time until the gate changes state.
  const frac = remain / (open ? TIDE_OPEN : TIDE_PERIOD - TIDE_OPEN);
  ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(23,58,94,0.25)';
  ctx.beginPath(); ctx.arc(mx, my - cs * 0.62, 11, 0, 7); ctx.stroke();
  ctx.strokeStyle = open ? '#1d9e75' : CORAL;
  ctx.beginPath(); ctx.arc(mx, my - cs * 0.62, 11, -Math.PI / 2, -Math.PI / 2 + frac * Math.PI * 2); ctx.stroke();
  text(open ? '≈' : '✕', mx, my - cs * 0.62 + 1, 13, INK, 'center');
}
function drawExit(now) {
  const e = G.world.exit, c = cellCentre(e.x, e.y), cs = c.cs;
  const open = exitOpen();
  const pulse = reducedMotion ? 0 : Math.sin(now * 4) * 3;
  ctx.save(); ctx.translate(c.x, c.y);
  ctx.strokeStyle = open ? '#1d9e75' : CORAL; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.arc(0, 0, cs * 0.72 + pulse, 0, 7); ctx.stroke();
  // Arch gate, deliberately bigger than one cell so it reads from anywhere.
  rr(-cs * 0.52, -cs * 0.72, cs * 1.04, cs * 1.3, cs * 0.4);
  ctx.fillStyle = open ? '#b8f0d8' : '#ffd9d4'; ctx.fill();
  ctx.lineWidth = 6; ctx.strokeStyle = CORAL; ctx.stroke();
  ctx.strokeStyle = INK; ctx.lineWidth = 4;
  if (open) {
    ctx.beginPath(); ctx.moveTo(-cs * 0.52, -cs * 0.2); ctx.lineTo(-cs * 0.86, cs * 0.1); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cs * 0.52, -cs * 0.2); ctx.lineTo(cs * 0.86, cs * 0.1); ctx.stroke();
    text('★', 0, cs * 0.12, cs * 0.66, '#1d9e75', 'center');
  } else {
    for (let i = -1; i <= 1; i++) {
      ctx.beginPath(); ctx.moveTo(i * cs * 0.3, -cs * 0.55); ctx.lineTo(i * cs * 0.3, cs * 0.5); ctx.stroke();
    }
    text('🔒', 0, cs * 0.14, cs * 0.52, INK, 'center');
  }
  rr(-cs * 0.62, -cs * 1.08, cs * 1.24, cs * 0.42, 8);
  ctx.fillStyle = CORAL; ctx.fill();
  ctx.lineWidth = 3.5; ctx.strokeStyle = INK; ctx.stroke();
  text('EXIT', 0, -cs * 0.86, Math.max(15, cs * 0.34), '#ffffff', 'center');
  ctx.restore();
}
function drawCrab(x, y, s, now) {
  const wig = reducedMotion ? 0 : Math.sin(now * 10 + x) * s * 0.05;
  ctx.save(); ctx.translate(x, y + wig * 0.4);
  ctx.strokeStyle = '#a32c22'; ctx.lineWidth = 4; ctx.lineCap = 'round';
  for (const side of [-1, 1]) {
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      ctx.moveTo(side * s * 0.4, s * (0.05 + i * 0.16));
      ctx.lineTo(side * s * 0.72, s * (0.3 + i * 0.18) + (i % 2 ? wig : -wig));
      ctx.stroke();
    }
    // Claw
    ctx.fillStyle = CORAL; ctx.strokeStyle = '#a32c22'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(side * s * 0.62, -s * 0.34, s * 0.24, 0, 7); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#fff3cf';
    ctx.beginPath(); ctx.moveTo(side * s * 0.62, -s * 0.34);
    ctx.lineTo(side * s * 0.86, -s * 0.52); ctx.lineTo(side * s * 0.8, -s * 0.22); ctx.closePath(); ctx.fill();
  }
  ctx.fillStyle = CORAL; ctx.strokeStyle = '#a32c22'; ctx.lineWidth = 3.5;
  ctx.beginPath(); ctx.ellipse(0, 0, s * 0.52, s * 0.4, 0, 0, 7); ctx.fill(); ctx.stroke();
  for (const side of [-1, 1]) {
    ctx.strokeStyle = '#a32c22'; ctx.lineWidth = 3.5;
    ctx.beginPath(); ctx.moveTo(side * s * 0.18, -s * 0.34); ctx.lineTo(side * s * 0.2, -s * 0.58); ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath(); ctx.arc(side * s * 0.2, -s * 0.62, s * 0.13, 0, 7); ctx.fill(); ctx.stroke();
    ctx.fillStyle = INK;
    ctx.beginPath(); ctx.arc(side * s * 0.2, -s * 0.62, s * 0.06, 0, 7); ctx.fill();
  }
  ctx.strokeStyle = '#7c1d15'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.arc(0, s * 0.12, s * 0.18, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();
  ctx.restore();
}
function drawOwl(x, y, s, face, now, badge = false) {
  const bob = reducedMotion || badge ? 0 : Math.sin(now * 6) * s * 0.05;
  ctx.save(); ctx.translate(x, y + bob); ctx.scale(face, 1);
  if (!badge) {
    ctx.fillStyle = 'rgba(23,58,94,0.22)';
    ctx.beginPath(); ctx.ellipse(0, s * 0.92, s * 0.62, s * 0.16, 0, 0, 7); ctx.fill();
  }
  // Wings
  ctx.fillStyle = TEAL; ctx.strokeStyle = INK; ctx.lineWidth = 3.5;
  for (const side of [-1, 1]) {
    ctx.beginPath();
    ctx.ellipse(side * s * 0.62, s * 0.12, s * 0.3, s * 0.58, side * 0.5, 0, 7);
    ctx.fill(); ctx.stroke();
  }
  // Body + belly
  ctx.fillStyle = '#2a9db8';
  ctx.beginPath(); ctx.ellipse(0, 0, s * 0.66, s * 0.78, 0, 0, 7); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#fff3cf';
  ctx.beginPath(); ctx.ellipse(0, s * 0.3, s * 0.44, s * 0.46, 0, 0, 7); ctx.fill();
  // Ear tufts + post cap
  ctx.fillStyle = '#2a9db8';
  for (const side of [-1, 1]) {
    ctx.beginPath(); ctx.moveTo(side * s * 0.3, -s * 0.66);
    ctx.lineTo(side * s * 0.62, -s * 0.98); ctx.lineTo(side * s * 0.66, -s * 0.5); ctx.closePath(); ctx.fill(); ctx.stroke();
  }
  ctx.fillStyle = CORAL;
  ctx.beginPath(); ctx.ellipse(0, -s * 0.68, s * 0.52, s * 0.3, 0, Math.PI, 0); ctx.fill(); ctx.stroke();
  rr(-s * 0.1, -s * 0.78, s * 0.86, s * 0.16, s * 0.08);
  ctx.fillStyle = '#c93329'; ctx.fill(); ctx.stroke();
  text('✉', -s * 0.08, -s * 0.8, s * 0.34, '#ffffff', 'center');
  // Face: big eyes (blink), beak, cheeks
  const blink = !reducedMotion && (now % 3.4) > 3.28;
  for (const side of [-1, 1]) {
    ctx.fillStyle = '#ffffff'; ctx.strokeStyle = INK; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(side * s * 0.28, -s * 0.3, s * 0.24, 0, 7); ctx.fill(); ctx.stroke();
    if (blink) {
      ctx.beginPath(); ctx.moveTo(side * s * 0.28 - s * 0.14, -s * 0.3);
      ctx.lineTo(side * s * 0.28 + s * 0.14, -s * 0.3); ctx.stroke();
    } else {
      ctx.fillStyle = INK;
      ctx.beginPath(); ctx.arc(side * s * 0.28 + s * 0.05, -s * 0.3, s * 0.11, 0, 7); ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath(); ctx.arc(side * s * 0.28 + s * 0.09, -s * 0.35, s * 0.04, 0, 7); ctx.fill();
    }
    ctx.fillStyle = 'rgba(255,150,140,0.75)';
    ctx.beginPath(); ctx.arc(side * s * 0.5, -s * 0.02, s * 0.12, 0, 7); ctx.fill();
  }
  ctx.fillStyle = GOLD; ctx.strokeStyle = '#b97a04'; ctx.lineWidth = 2.5;
  ctx.beginPath(); ctx.moveTo(-s * 0.13, -s * 0.1); ctx.lineTo(s * 0.13, -s * 0.1);
  ctx.lineTo(0, s * 0.08); ctx.closePath(); ctx.fill(); ctx.stroke();
  // Satchel with a letter — the reason for the whole trip.
  ctx.strokeStyle = '#8a5a2b'; ctx.lineWidth = s * 0.09;
  ctx.beginPath(); ctx.moveTo(-s * 0.5, -s * 0.42); ctx.lineTo(s * 0.42, s * 0.42); ctx.stroke();
  rr(s * 0.18, s * 0.3, s * 0.56, s * 0.46, s * 0.1);
  ctx.fillStyle = '#b5762f'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = INK; ctx.stroke();
  rr(s * 0.26, s * 0.18, s * 0.4, s * 0.28, 3);
  ctx.fillStyle = '#ffffff'; ctx.fill(); ctx.stroke();
  text('✉', s * 0.46, s * 0.33, s * 0.3, CORAL, 'center');
  // Feet
  ctx.strokeStyle = GOLD; ctx.lineWidth = 4; ctx.lineCap = 'round';
  for (const side of [-1, 1]) {
    ctx.beginPath(); ctx.moveTo(side * s * 0.24, s * 0.74); ctx.lineTo(side * s * 0.24, s * 0.9); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(side * s * 0.24 - 6, s * 0.92); ctx.lineTo(side * s * 0.24 + 8, s * 0.92); ctx.stroke();
  }
  ctx.restore();
}
function drawSignpost(x, y, s) {
  ctx.save(); ctx.translate(x, y);
  ctx.fillStyle = '#8a5a2b'; ctx.fillRect(-3, -s * 0.5, 6, s);
  rr(-s * 0.1, -s * 0.62, s * 0.72, s * 0.34, 5);
  ctx.fillStyle = GOLD; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = INK; ctx.stroke();
  text('➤', s * 0.26, -s * 0.44, s * 0.3, INK, 'center');
  ctx.restore();
}

function drawEntities(now) {
  const w = G.world, cs = cellSize();
  const startC = cellCentre(w.start.x, w.start.y);
  rr(startC.x - cs * 0.42, startC.y - cs * 0.42, cs * 0.84, cs * 0.84, 10);
  ctx.fillStyle = 'rgba(29,158,117,0.25)'; ctx.fill();
  text('⚓', startC.x, startC.y + cs * 0.3, cs * 0.4, TEAL, 'center');
  for (const b of w.buoys) { const c = cellCentre(b.x, b.y); drawBuoy(c.x, c.y, cs, now); }
  for (const mb of w.mailboxes) { const c = cellCentre(mb.x, mb.y); drawMailbox(c.x, c.y, cs * 0.92, mb.lit); }
  for (const sh of w.shells) if (!sh.taken) { const c = cellCentre(sh.x, sh.y); drawShell(c.x, c.y, cs * 0.8); }
  for (const s of G.signposts) { const c = cellCentre(s.x, s.y); drawSignpost(c.x - cs * 0.24, c.y, cs * 0.8); }
  for (const gate of w.gates) drawTideGate(gate, now);
  drawExit(now);
  for (const st of w.stamps) if (!st.taken) { const c = cellCentre(st.x, st.y); drawStamp(c.x, c.y, cs * 0.72, st.hue, now); }
  for (const crab of w.crabs) {
    const c = cellCentre(crab.x, crab.y);
    drawCrab(c.x, c.y, cs * 0.78, now);
  }
  const p = G.player, pc = cellCentre(p.x, p.y);
  if (!(p.invuln > 0 && Math.floor(now * 10) % 2 === 0)) {
    drawOwl(pc.x, pc.y - cs * 0.08, cs * 0.66, p.face, now);
  }
  // Click-route preview dots.
  ctx.fillStyle = 'rgba(23,58,94,0.55)';
  for (const q of p.queue.slice(0, 40)) {
    const c = cellCentre(q.x, q.y);
    ctx.beginPath(); ctx.arc(c.x, c.y, 3.5, 0, 7); ctx.fill();
  }
}

// --- Instrument panel: big numbers, stamp slots, filling minimap, legend ---
function drawPanel(now) {
  rr(PANEL.x, PANEL.y, PANEL.w, PANEL.h, 18);
  ctx.fillStyle = '#fff6dc'; ctx.fill();
  ctx.lineWidth = 5; ctx.strokeStyle = INK; ctx.stroke();
  const x = PANEL.x + 22, wdt = PANEL.w - 44;
  text(G.world.def.name.toUpperCase(), x, PANEL.y + 34, 21, INK);
  text(`Harbour ${G.levelIndex + 1} of 5 · par ${fmtTime(G.world.def.par)}`, x, PANEL.y + 60, 15, TEAL, 'left', 700);
  // Stamp slots — filled = collected, dashed outline = still out there.
  for (let i = 0; i < STAMPS_PER_LEVEL; i++) {
    const sx = x + 40 + i * 78, sy = PANEL.y + 112;
    if (i < G.stampsGot) drawStamp(sx, sy, 44, i, 0);
    else {
      ctx.save(); ctx.translate(sx, sy); ctx.rotate(-0.08);
      rr(-24, -30, 48, 60, 5);
      ctx.setLineDash([5, 5]); ctx.lineWidth = 3; ctx.strokeStyle = '#b8a888'; ctx.stroke(); ctx.setLineDash([]);
      text('?', 0, 2, 30, '#b8a888', 'center');
      ctx.restore();
    }
  }
  text(`${G.stampsGot}/3`, PANEL.x + PANEL.w - 24, PANEL.y + 104, 40,
    exitOpen() ? '#1d9e75' : CORAL, 'right');
  text('STAMPS', PANEL.x + PANEL.w - 24, PANEL.y + 134, 13, TEAL, 'right');
  // Big stat rows.
  const stats = [
    ['⏱ TIME', fmtTime(G.time)], ['👣 STEPS', String(G.steps)],
    ['🗺 MAP', mapPercent() + '%'], ['★ SCORE', String(G.totalScore + (G.mode === 'levelDone' || G.mode === 'gameDone' ? 0 : G.score))],
  ];
  stats.forEach(([label, value], i) => {
    const sx = x + (i % 2) * (wdt / 2), sy = PANEL.y + 172 + Math.floor(i / 2) * 58;
    rr(sx, sy - 24, wdt / 2 - 8, 50, 12);
    ctx.fillStyle = '#ffe3a3'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = INK; ctx.stroke();
    text(label, sx + 12, sy - 8, 13, TEAL);
    text(value, sx + 12, sy + 13, 25, INK);
  });
  // Filling minimap: explored cells light up teal as you walk.
  const mmY = PANEL.y + 302, mmH = 148;
  text('CHART FILLS AS YOU WALK', x, mmY - 12, 13, TEAL);
  rr(x, mmY, wdt, mmH, 12);
  ctx.fillStyle = '#173a5e'; ctx.fill();
  const m = G.world.maze;
  const mcs = Math.min((wdt - 16) / m.cols, (mmH - 16) / m.rows);
  const ox = x + (wdt - mcs * m.cols) / 2, oy = mmY + (mmH - mcs * m.rows) / 2;
  for (const c of m.cells) {
    ctx.fillStyle = G.explored.has(keyOf(c.x, c.y)) ? '#2ec4b6' : 'rgba(255,255,255,0.13)';
    ctx.fillRect(ox + c.x * mcs + 0.5, oy + c.y * mcs + 0.5, mcs - 1, mcs - 1);
  }
  ctx.fillStyle = CORAL;
  ctx.beginPath(); ctx.arc(ox + (G.player.x + 0.5) * mcs, oy + (G.player.y + 0.5) * mcs, 5, 0, 7); ctx.fill();
  text('★', ox + (G.world.exit.x + 0.5) * mcs, oy + (G.world.exit.y + 0.5) * mcs + 1, 15, '#ffd23f', 'center');
  for (const st of G.world.stamps) {
    if (!st.taken) text('✦', ox + (st.x + 0.5) * mcs, oy + (st.y + 0.5) * mcs + 1, 13, '#ffffff', 'center');
  }
  // Legend (icon + word pairs).
  const legend = [
    ['★', CORAL, 'stamp ×3'], ['✉', '#2470c2', 'mailbox = checkpoint'],
    ['≈', TEAL, 'tide gate (timed)'], ['🦀', CORAL, 'crab +8s → mailbox'],
    ['⇄', TEAL, 'buoy pair teleports'], ['¢', GOLD, 'gold shell +150'],
  ];
  legend.forEach(([icon, color, label], i) => {
    const ly = PANEL.y + 478 + i * 21;
    text(icon, x + 10, ly, 16, color, 'center');
    text(label, x + 28, ly, 14.5, INK, 'left', 700);
  });
  drawTouchPad();
}

function drawTouchPad() {
  const cx = PANEL.x + PANEL.w - 78, cy = PANEL.y + PANEL.h - 66, s = 46;
  const pad = [
    { id: 'up', label: '▲', x: cx - s / 2, y: cy - s - 4 },
    { id: 'left', label: '◀', x: cx - s - 6, y: cy - s / 2 },
    { id: 'right', label: '▶', x: cx + 6, y: cy - s / 2 },
    { id: 'down', label: '▼', x: cx - s / 2, y: cy + 4 },
  ];
  for (const b of pad) {
    rr(b.x, b.y, s, s, 12);
    ctx.fillStyle = '#ffe3a3'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = INK; ctx.stroke();
    text(b.label, b.x + s / 2, b.y + s / 2 + 1, 20, INK, 'center');
    hitAreas.push({ ...b, w: s, h: s });
  }
  text('tap a corridor to auto-walk', PANEL.x + 22, PANEL.y + PANEL.h - 18, 13.5, TEAL, 'left', 700);
}

// Message toast + mode overlays. Overlays sit low / to the side so the
// maze — and the EXIT — stay visible behind them.
function drawOverlays(now) {
  if (G.message && now < G.messageUntil && G.mode === 'play') {
    ctx.font = '800 19px "Trebuchet MS", Verdana, sans-serif';
    const wdt = Math.min(840, ctx.measureText(G.message).width + 44);
    rr(CHART.x + (CHART.w - wdt) / 2, CHART.y + CHART.h - 58, wdt, 44, 22);
    ctx.fillStyle = 'rgba(23,58,94,0.92)'; ctx.fill();
    text(G.message, CHART.x + CHART.w / 2, CHART.y + CHART.h - 35, 19, '#fff6dc', 'center');
  }
  if (G.mode === 'paused' || G.mode === 'help') {
    rr(300, 210, 620, 330, 20);
    ctx.fillStyle = 'rgba(255,246,220,0.97)'; ctx.fill();
    ctx.lineWidth = 5; ctx.strokeStyle = INK; ctx.stroke();
    text(G.mode === 'paused' ? '❚❚ PAUSED' : 'HOW TO PLAY', 610, 252, 32, INK, 'center');
    const lines = [
      'Arrows / WASD — move        Shift — sprint',
      'Click / tap a corridor — auto-walk there',
      'Space — plant a signpost    R — restart harbour',
      'P — pause    M — mute    H — this help',
      '',
      'Collect 3 ★ stamps to open the red EXIT.',
      'Tide gates ≈ open and close on a timer ring.',
      'Crabs 🦀 cost +8s and send you to the last ✉ mailbox.',
      'Buoys ⇄ teleport in pairs. Gold shells ¢ = +150.',
    ];
    lines.forEach((l, i) => text(l, 610, 300 + i * 27, 18, INK, 'center', 700));
  }
  if (G.mode === 'levelDone' || G.mode === 'gameDone') {
    const done = G.mode === 'gameDone';
    // Low banner over the chart's bottom rows only — EXIT and panel stay clear.
    rr(96, 516, 624, 158, 20);
    ctx.fillStyle = 'rgba(255,246,220,0.97)'; ctx.fill();
    ctx.lineWidth = 5; ctx.strokeStyle = '#1d9e75'; ctx.stroke();
    drawOwl(196, 596, 40, 1, now);
    text(done ? '🏆 ALL FIVE HARBOURS DELIVERED!' : `✉ ${G.world.def.name} — DELIVERED!`,
      252, 552, 24, INK);
    text(done
      ? `Total score ${G.totalScore} · total time ${fmtTime(G.totalTime)} · map ${mapPercent()}%`
      : `Score ${G.score} · time ${fmtTime(G.time)} · steps ${G.steps} · map ${mapPercent()}% · shells ${G.shellsGot}`,
      252, 584, 17.5, TEAL, 'left', 700);
    const label = done ? '↻ PLAY AGAIN (Enter)' : `NEXT HARBOUR ▶  ${LEVELS[G.levelIndex + 1].name} (Enter)`;
    rr(252, 606, 470, 46, 14);
    ctx.fillStyle = CORAL; ctx.fill();
    ctx.lineWidth = 3.5; ctx.strokeStyle = INK; ctx.stroke();
    text(label, 487, 630, 18, '#ffffff', 'center');
    hitAreas.push({ id: 'next', x: 252, y: 606, w: 470, h: 46 });
  }
}

function render(nowMs) {
  const now = nowMs / 1000;
  hitAreas = [];
  drawBackdrop(now);
  drawTopBar();
  drawChartPaper();
  drawFloorAndWalls();
  drawEntities(now);
  drawPanel(now);
  drawOverlays(now);
}

// Pointer: buttons first, then click/tap a chart cell to auto-walk there.
canvas.addEventListener('pointerdown', (e) => {
  AudioKit.unlock();
  canvas.focus();
  const rect = canvas.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / rect.width) * W;
  const y = ((e.clientY - rect.top) / rect.height) * H;
  for (const hit of [...hitAreas].reverse()) {
    if (x >= hit.x && x <= hit.x + hit.w && y >= hit.y && y <= hit.y + hit.h) {
      if (['up', 'down', 'left', 'right'].includes(hit.id)) {
        if (G.mode === 'play') queueStep(DIRS.findIndex((d) => d.name === hit.id));
      } else if (hit.id === 'pause') G.mode = G.mode === 'paused' ? 'play' : 'paused';
      else if (hit.id === 'help') G.mode = G.mode === 'help' ? 'play' : 'help';
      else if (hit.id === 'mute') { G.muted = !G.muted; say(G.muted ? 'Sound off.' : 'Sound on.'); }
      else if (hit.id === 'restart') startLevel(G.levelIndex);
      else if (hit.id === 'next') primaryAction();
      return;
    }
  }
  if (G.mode !== 'play') return;
  const o = mazeOrigin();
  const cx = Math.floor((x - o.x) / o.cs), cy = Math.floor((y - o.y) / o.cs);
  if (G.world.maze.at(cx, cy)) walkTo(cx, cy);
});

// ---------------------------------------------------------------------------
// 12. Deterministic shot states (?shot=cover|start|deep|win&seed=7).
//     Each one really walks the owl along BFS routes, collecting for real,
//     then freezes the clock — screenshots show genuine mid-game states.
// ---------------------------------------------------------------------------
function simulateWalk(waypoints, stopShortOfLast = 0) {
  for (const wp of waypoints) {
    let guard = 0;
    while (guard++ < 600) {
      const path = findPath(G.world.maze, G.player.cx, G.player.cy, wp.x, wp.y, null) || [];
      if (path.length <= stopShortOfLast) break;
      G.player.cx = G.player.x = path[0].x;
      G.player.cy = G.player.y = path[0].y;
      onEnterCell(path[0].x, path[0].y);
      if (G.mode !== 'play') return;
    }
  }
  G.time = Math.round(G.steps * 0.85);
  G.message = ''; G.messageUntil = 0;
}
function applyShot(name) {
  if (name === 'start') {
    startLevel(0, false);
    G.message = ''; G.messageUntil = 0;
  } else if (name === 'cover') {
    startLevel(1, false);
    const [s0, s1, s2] = G.world.stamps;
    simulateWalk([s0, s1]);
    simulateWalk([s2], 4); // en route to the third stamp, ink trail behind
    G.score += 0; // stamps/shells already scored by onEnterCell
    // Tide gate about to open: ring nearly full, bars still shut.
    for (const gate of G.world.gates) gate.phase = TIDE_PERIOD - 0.8 - G.time;
    if (G.world.crabs[0]) { const c = G.world.crabs[0]; c.seg = Math.floor(c.route.length / 2); c.t = 0.5;
      c.x = (c.route[c.seg].x + c.route[c.seg + 1].x) / 2; c.y = (c.route[c.seg].y + c.route[c.seg + 1].y) / 2; }
    say('Two stamps aboard — one more opens the EXIT!', 99);
  } else if (name === 'deep') {
    startLevel(3, false);
    simulateWalk([...G.world.stamps]);
    simulateWalk([G.world.exit], 3); // EXIT open, three steps away
    say('All 3 stamps! EXIT is open — mind the crabs.', 99);
  } else if (name === 'win') {
    startLevel(4, false);
    G.totalScore = 8450; G.totalTime = 412; // four harbours already delivered
    simulateWalk([...G.world.stamps]);
    simulateWalk([G.world.exit]); // stepping in finishes the game for real
  } else {
    startLevel(0, false);
    return;
  }
  G.frozen = true;
}

// Main loop with clamped delta so a background tab never teleports anyone.
let lastMs = performance.now();
function frame(nowMs) {
  const dt = clamp((nowMs - lastMs) / 1000, 0, 0.05);
  lastMs = nowMs;
  update(dt);
  render(nowMs);
  requestAnimationFrame(frame);
}

if (shotName) { document.body.classList.add('shot'); applyShot(shotName); }
else startLevel(0, false);
canvas.focus();
requestAnimationFrame(frame);

// Small test/inspection handle: read state, or drive the same walkTo()
// that a mouse click uses. (Also handy in the browser console.)
window.__tidepost = {
  state: () => ({
    level: G.levelIndex + 1, mode: G.mode, stamps: G.stampsGot,
    exitOpen: exitOpen(), time: Math.round(G.time), steps: G.steps,
    score: G.score, totalScore: G.totalScore, map: mapPercent(),
    player: { x: G.player.cx, y: G.player.cy },
    exit: { ...G.world.exit },
    stampsLeft: G.world.stamps.filter((s) => !s.taken).map((s) => ({ x: s.x, y: s.y })),
    queue: G.player.queue.length, crabHits: G.crabHits, shells: G.shellsGot,
  }),
  walkTo, startLevel,
};
