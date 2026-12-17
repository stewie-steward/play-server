/* Determinism spike: runs a scripted, seeded game on a game's own sim and returns hash checkpoints.
 * Same file runs in the browser (spike.html) and in node (server compares both). Classic script, UMD. */
(function (root, factory) { if (typeof module === 'object' && module.exports) module.exports = factory(); else root.SpikeRun = factory(); })(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var STEP = 600;
  function r3(v) { return Math.round(v * 1000) | 0; }
  function fnv(h, v) { h ^= v & 0xff; h = Math.imul(h, 16777619); h ^= (v >> 8) & 0xff; h = Math.imul(h, 16777619); h ^= (v >> 16) & 0xff; h = Math.imul(h, 16777619); return h; }

  var PLANS = {
    'col-strat': function (S) {
      var g = S.newGame({ seed: 20261217 }), types = ['infantry', 'vehicle', 'helicopter', 'rocketeer', 'artillery', 'air'], out = [];
      var total = 7200;
      for (var t = 0; t < total; t++) {
        if (t % 70 === 0) { try { S.playerSpawn(g, types[(t / 70) % 6], (t / 70 * 5) % 3); } catch (e) {} }
        S.tick(g);
        if ((t + 1) % STEP === 0) out.push([t + 1, hashCol(g)]);
      }
      return out;
    },
    'storm-castle': function (S) {
      var g = S.newGame({ seed: 20261217 }), out = [], codes = ['B', 'A', 'F', 'T'], total = 7200;
      for (var t = 0; t < total; t++) {
        if (t % 240 === 0) { try { S.act(g, { a: 'b', s: (t / 240) % 6, k: codes[(t / 240) % 4] }); } catch (e) {} }
        S.tick(g);
        if ((t + 1) % STEP === 0) out.push([t + 1, String(S.hash(g))]);
      }
      return out;
    },
    'conquering-settlers': function (S) {
      var g = S.newGame({ seed: 20261217, size: 'small' }), out = [], total = 3600;
      for (var t = 0; t < total; t++) {
        S.tick(g);
        if ((t + 1) % 300 === 0) out.push([t + 1, String(S.hash(g))]);
      }
      return out;
    },
  };
  function hashCol(g) {
    var h = 0x811c9dc5 | 0;
    h = fnv(h, g.ticks); h = fnv(h, r3(g.credits.p)); h = fnv(h, r3(g.credits.e));
    for (var i = 0; i < g.units.length; i++) { var u = g.units[i]; h = fnv(h, r3(u.x)); h = fnv(h, r3(u.y)); h = fnv(h, r3(u.hp)); }
    return String(h);
  }
  return { PLANS: PLANS, run: function (id, Sim) { var p = PLANS[id]; if (!p) throw new Error('no spike plan for ' + id); return p(Sim); } };
});
