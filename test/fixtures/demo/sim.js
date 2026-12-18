// Deterministic toy sim used by the demo game and by the server tests (no DOM, seeded RNG, integer math only).
export const W = 16, H = 16, END_TURN = 600;

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Sim {
  constructor(seed, players) {
    this.rnd = mulberry32(seed);
    this.players = players; // [{slot, team}]
    this.owner = new Int8Array(W * H).fill(-1);     // team index or -1
    this.gold = new Uint8Array(W * H);
    this.score = new Array(8).fill(0);
    this.tick = 0;
  }
  // inputs: tap on a cell claims it for the player's team (gold counts 3)
  act(slot, d) {
    const p = this.players[slot];
    if (!p || !d || !Number.isInteger(d.x) || !Number.isInteger(d.y) || d.x < 0 || d.y < 0 || d.x >= W || d.y >= H) return;
    const i = d.y * W + d.x;
    if (this.owner[i] === p.team) return;
    if (this.owner[i] >= 0) this.score[this.owner[i]] -= this.gold[i] ? 3 : 1;
    this.owner[i] = p.team;
    this.score[p.team] += this.gold[i] ? 3 : 1;
  }
  step() {
    this.tick++;
    if (this.tick % 30 === 0) { const i = Math.floor(this.rnd() * W * H); this.gold[i] = 1; }
  }
  hash() {
    let h = 0x811c9dc5;
    const mix = (v) => { h ^= v & 0xff; h = Math.imul(h, 0x01000193); };
    for (let i = 0; i < this.owner.length; i++) { mix(this.owner[i] + 1); mix(this.gold[i]); }
    for (const s of this.score) { mix(s); mix(s >> 8); }
    mix(this.tick); mix(this.tick >> 8);
    return (h >>> 0).toString(16);
  }
}
