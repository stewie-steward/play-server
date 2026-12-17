// Child process: run the determinism spike for one game in node and print the checkpoints as JSON.
// usage: node spike-node.js <path to game's sim.js> <game id>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain functions instead of vm contexts: code in a separate vm realm runs several times slower.
function load(file, extra = {}) {
  const ctx = { ...extra };
  ctx.self = ctx;
  new Function('self', 'module', fs.readFileSync(file, 'utf8') + '\n//# sourceURL=' + file).call(ctx, ctx, ctx.module);
  return ctx;
}
const here = path.dirname(fileURLToPath(import.meta.url));
const [simFile, id] = process.argv.slice(2);
const SR = load(path.join(here, '..', 'public', 'spike', 'run.js')).SpikeRun;
const sim = load(simFile, { module: { exports: {} } });
const t0 = Date.now();
const r = SR.run(id, sim.module.exports);
process.stdout.write(JSON.stringify({ id, engine: 'node ' + process.version, ms: Date.now() - t0, checkpoints: r.checkpoints, actions: r.actions }));
