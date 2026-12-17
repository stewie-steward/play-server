// Child process: run the determinism spike for one game in node and print the checkpoints as JSON.
// usage: node spike-node.js <path to game's sim.js> <game id>
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function load(file, extra = {}) {
  const ctx = { console, ...extra };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return ctx;
}
const here = path.dirname(fileURLToPath(import.meta.url));
const [simFile, id] = process.argv.slice(2);
const SR = load(path.join(here, '..', 'public', 'spike', 'run.js')).SpikeRun;
const sim = load(simFile, { module: { exports: {} } });
const t0 = Date.now();
const checkpoints = SR.run(id, sim.module.exports);
process.stdout.write(JSON.stringify({ id, engine: 'node ' + process.version, ms: Date.now() - t0, checkpoints }));
