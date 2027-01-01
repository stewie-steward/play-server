// Child process: play a replay code with the game's own rules and say what the score was.
// stdin {"sim": <path of sim.js>, "game": <id>, "replay": <code>}; stdout {"score", "version", "filters", "detail", "uniq"} or {"error"}.
import fs from 'node:fs';

function load(file) {
  const module = { exports: {} }, ctx = { module };
  ctx.self = ctx;
  new Function('self', 'module', fs.readFileSync(file, 'utf8') + '\n//# sourceURL=' + file).call(ctx, ctx, module);
  return module.exports;
}
class Refused extends Error {}
const refuse = (m) => { throw new Refused(m); };
const MAX_TICKS = 3_000_000;

const decode = (S, code) => S.decodeReplay(code) || refuse('This replay cannot be played with these rules');
const run = (step, over) => { let n = 0; while (!over() && n++ < MAX_TICKS) if (step() === false) break; if (!over()) refuse('The replay ends before the game does'); };
const setupKey = (u) => (u ? JSON.stringify([u.foe, u.field, u.twist, !!u.fixed, u.boost || 0, u.perks || []]) : '');

const GAMES = {
  'col-strat'(S, code) {
    const rp = decode(S, code);
    // the shared list holds quick matches: campaign and daily battles have their own rules
    if (rp.setup) {
      const plain = S.newGame({ rules: rp.rules, seed: rp.seed, income: rp.income, difficulty: rp.difficulty }).setup;
      const drawn = S.setupOf ? S.setupOf(rp.seed) : null;
      const norm = (u) => (u && rp.rules < 5 ? { ...u, boost: 0, perks: [] } : u);
      if (setupKey(rp.setup) !== setupKey(norm(plain)) && setupKey(rp.setup) !== setupKey(norm(drawn))) refuse('Campaign and daily battles are not listed here');
    }
    const r = S.newReplay(rp);
    run(() => S.replayTick(r), () => !!r.g.over);
    const g = r.g, sc = S.score(g);
    return { score: sc.total, version: rp.rules, filters: { difficulty: g.lowDiff || rp.difficulty, income: String(Math.round(g.income * 10) / 10) },
      detail: { win: g.over === 'win', t: Math.round(g.t), spent: Math.round(g.stats.p.spent) }, uniq: `${rp.seed}:${rp.difficulty}` };
  },
  'castle-storm'(S, code) {
    const rp = decode(S, code), r = S.newReplay(rp);
    run(() => S.replayTick(r), () => !!r.g.over);
    return { score: S.score(r.g), version: rp.rules, filters: { difficulty: rp.difficulty }, detail: { t: Math.round(S.secs(r.g)) }, uniq: `${rp.seed}:${rp.difficulty}` };
  },
  'conquering-settlers'(S, code) {
    const rp = decode(S, code), r = S.newReplay(rp);
    run(() => S.replayTick(r), () => !!r.g.over);
    const g = r.g;
    return { score: S.score(g), version: rp.rules, filters: { difficulty: rp.difficulty, size: rp.size },
      detail: { win: !!g.won, t: Math.round(S.secs(g)), kills: g.kills, buildings: g.bkills }, uniq: `${rp.seed}:${rp.difficulty}:${rp.size}` };
  },
  'card-skirmish'(S, code) {
    const rp = decode(S, code);
    if (rp.ai[0] || !rp.ai[1]) refuse('Only games against the computer are listed');
    const r = S.newReplay(rp);
    run(() => { if (r.g.tick >= rp.end) return false; S.replayTick(r); }, () => !!r.g.over);
    const g = r.g;
    return { score: S.score(g), version: rp.rules, filters: { difficulty: g.diff, deck: g.decks[0] },
      detail: { win: g.winner === 0, t: Math.round(S.secs(g)), turns: g.ts[0] }, uniq: `${rp.seed}:${rp.decks.join('')}:${g.diff}` };
  },
};

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let out;
  try {
    const { sim, game, replay } = JSON.parse(input);
    out = GAMES[game](load(sim), String(replay));
    if (!Number.isSafeInteger(out.score) || out.score < 0) refuse('The replay gives no score');
  } catch (e) {
    if (!(e instanceof Refused)) process.stderr.write(String(e.stack || e) + '\n');
    out = { error: e instanceof Refused ? e.message : 'This replay cannot be checked' };
  }
  process.stdout.write(JSON.stringify(out));
});
