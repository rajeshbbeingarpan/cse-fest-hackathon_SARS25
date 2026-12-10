'use strict';
// Replays Night 0 like the grader: "seq" deliveries one by one, an "ooo" wave sent together in its listed order
// with a small stagger. Compares status and every graded field (explanation is not graded).
//   node service/test/replay.js                    -> starts the server in-process
//   NW_TARGET=https://your-app.onrender.com node service/test/replay.js   -> tests a deployed service
const path = require('path');
const N0 = require(path.join(__dirname, '../../problem_set/Night_Watch_Night_0.json'));
const GRADED = ['decision', 'reason_codes', 'matched_rules', 'actions', 'balance_after', 'facts', 'error'];

async function post(base, ev) {
  const r = await fetch(base + '/decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev), signal: AbortSignal.timeout(8000) });
  return { status: r.status, body: await r.json() };
}

async function main() {
  let base = process.env.NW_TARGET, srv;
  if (!base) {
    process.env.NW_QUIET = '1';
    srv = require('../server').server;
    await new Promise(r => srv.listen(0, r));
    base = `http://127.0.0.1:${srv.address().port}`;
  }
  const h = await fetch(base + '/health').then(r => r.json());
  console.log('health:', JSON.stringify(h), 'at', base);
  // fresh session id so a deployed service can be replayed many times
  const sid = 'REPLAY-' + Date.now();
  const deliveries = N0.deliveries.map(d => ({ ...d, event: { ...d.event, session_id: sid } }));
  let bad = 0; const t0 = Date.now();
  const check = (d, got) => {
    const diffs = [];
    if (got.status !== d.status) diffs.push(`status ${got.status} != ${d.status}`);
    for (const k of GRADED) if (k in d.body || k in got.body) {
      if (!(k in d.body) && (k === 'facts' || k === 'balance_after')) continue;          // allowed extras
      if (JSON.stringify(got.body[k]) !== JSON.stringify(d.body[k])) diffs.push(`${k}: got ${JSON.stringify(got.body[k])} want ${JSON.stringify(d.body[k])}`);
    }
    bad += diffs.length;
    console.log(`${diffs.length ? 'DIFF ' : 'ok   '} seq ${String(d.event.seq).padEnd(3)} ${d.event.type.padEnd(14)} ${got.status} ${got.body.decision || got.body.error}${diffs.length ? '\n      ' + diffs.join('\n      ') : ''}`);
  };
  for (let i = 0; i < deliveries.length;) {
    const d = deliveries[i];
    if (d.wave === 'seq') { check(d, await post(base, d.event)); i++; continue; }
    // a wave: consecutive deliveries with the same wave/block, sent together in the listed order
    const wave = []; while (i < deliveries.length && deliveries[i].wave === d.wave && deliveries[i].block === d.block) wave.push(deliveries[i++]);
    const results = await Promise.all(wave.map((w, k) => new Promise(r => setTimeout(r, 50 * k)).then(() => post(base, w.event))));
    wave.forEach((w, k) => check(w, results[k]));
  }
  console.log(bad ? `\n${bad} differences` : `\nNight 0: all ${deliveries.length} deliveries match (${Date.now() - t0} ms)`);
  if (srv) srv.close();
  if (bad) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
