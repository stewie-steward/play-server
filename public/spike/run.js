/* Determinism spike: runs a scripted, seeded game on a game's own sim and returns bit-exact hash checkpoints.
 * Same file runs in the browser (/spike/) and in node (src/spike-node.js, the server's reference run). Classic script, UMD.
 * run(id, Sim) -> { checkpoints: [[tick, hash]], actions: { tried, ok } } */
(function (root, factory) { if (typeof module === 'object' && module.exports) module.exports = factory(); else root.SpikeRun = factory(); })(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var STEP = 600;

  // ---- bit-exact hash of a whole state object: every number by its 64 raw bits, typed arrays, strings, booleans ----
  var f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);
  function mix(h, v) { h ^= v; return Math.imul(h, 16777619) ^ (h >>> 15); }
  function deepHash(root) {
    var h = 0x811c9dc5 | 0, seen = new Set();
    (function walk(v, depth) {
      switch (typeof v) {
        case 'number': f64[0] = v; h = mix(h, u32[0]); h = mix(h, u32[1]); return;
        case 'boolean': h = mix(h, v ? 1 : 2); return;
        case 'string': h = mix(h, v.length); for (var i = 0; i < v.length; i++) h = mix(h, v.charCodeAt(i)); return;
        case 'undefined': h = mix(h, 3); return;
        case 'function': return;
      }
      if (v === null) { h = mix(h, 4); return; }
      if (depth > 12 || seen.has(v)) return;
      seen.add(v);
      if (ArrayBuffer.isView(v)) { var a = v; for (var j = 0; j < a.length; j++) { if (a.BYTES_PER_ELEMENT === 8) { f64[0] = a[j]; h = mix(h, u32[0]); h = mix(h, u32[1]); } else h = mix(h, a[j] | 0); } return; }
      var tag = Object.prototype.toString.call(v); // not instanceof: the sim may come from another realm (node vm)
      if (tag === '[object Map]') { v.forEach(function (x, k) { walk(k, depth + 1); walk(x, depth + 1); }); return; }
      if (tag === '[object Set]') { v.forEach(function (x) { walk(x, depth + 1); }); return; }
      if (Array.isArray(v)) { h = mix(h, v.length); for (var i2 = 0; i2 < v.length; i2++) walk(v[i2], depth + 1); return; }
      var ks = Object.keys(v);
      for (var k2 = 0; k2 < ks.length; k2++) { h = mix(h, ks[k2].length); walk(v[ks[k2]], depth + 1); }
    })(root, 0);
    return (h >>> 0).toString(16);
  }

  var PLANS = {
    'col-strat': function (S, acts) {
      var g = S.newGame({ seed: 20261217 }), out = [], types = ['infantry', 'vehicle', 'helicopter', 'rocketeer', 'artillery', 'air'], n = 0;
      for (var t = 0; t < 7200; t++) {
        if (t % 25 === 0) { acts.tried++; if (!S.playerSpawn(g, types[n % 6], (n * 5) % 3)) acts.ok++; n++; }
        S.tick(g);
        if ((t + 1) % STEP === 0) out.push([t + 1, deepHash(g)]);
      }
      // two-player (multiplayer) mode: both slots deploy, checkpoints are numbered from 100000
      var p = S.newGame({ seed: 20261218, pvp: true });
      if (p.pvp) {
        p.credits.p = p.credits.e = 300;
        for (var u = 0; u < 5400; u++) {
          if (u % 40 === 0) { acts.tried += 2; if (!S.apply(p, { a: 's', t: types[(u / 40) % 6 | 0], c: (u / 40 * 3) % 3 | 0 }, 0)) acts.ok++; if (!S.apply(p, { a: 's', t: types[(u / 40 + 2) % 6 | 0], c: 4 + ((u / 40 * 5) % 3 | 0) }, 1)) acts.ok++; }
          S.tick(p);
          if ((u + 1) % STEP === 0) out.push([100000 + u + 1, deepHash(p)]);
        }
      }
      return out;
    },
    'castle-storm': function (S, acts) {
      var g = S.newGame({ seed: 20261217 }), out = [], codes = ['B', 'A', 'F', 'T'], n = 0;
      for (var t = 0; t < 7200; t++) {
        if (t % 60 === 0) { acts.tried++; if (!S.act(g, { a: 'b', s: n % 6, k: codes[n % 4] })) acts.ok++; n++; }
        S.tick(g);
        if ((t + 1) % STEP === 0) out.push([t + 1, deepHash(g)]);
      }
      return out;
    },
    'conquering-settlers': function (S, acts) {
      var g = S.newGame({ seed: 20261217, size: 'small' }), out = [], kinds = ['timber', 'hunter', 'miner', 'barracks', 'tower', 'store'], n = 0;
      for (var t = 0; t < 3600; t++) {
        if (t % 40 === 0) {
          var k = kinds[n++ % kinds.length], tc = g.tcs[0], done = false;
          acts.tried++;
          for (var r = 3; r < 16 && !done; r++) for (var dy = -r; dy <= r && !done; dy++) for (var dx = -r; dx <= r && !done; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
            var x = Math.floor(tc.cx + dx), y = Math.floor(tc.cy + dy);
            if (!S.placeError(g, 0, k, x, y, false, 0) && !S.act(g, { a: 'b', k: k, x: x, y: y })) { acts.ok++; done = true; }
          }
        }
        S.tick(g);
        if ((t + 1) % 600 === 0) out.push([t + 1, deepHash(g)]);
      }
      return out;
    },
  };
  return {
    PLANS: PLANS, deepHash: deepHash,
    run: function (id, Sim) {
      var p = PLANS[id]; if (!p) throw new Error('no spike plan for ' + id);
      var acts = { tried: 0, ok: 0 };
      return { checkpoints: p(Sim, acts), actions: acts };
    },
  };
});
