'use strict';
// Messy delivery and bank mechanics against the in-process server (no LLM key needed: rules use the fast path,
// and the 422 test relies on no provider being configured).
process.env.NW_QUIET = '1';
process.env.NW_PROVIDERS = 'none';
const assert = require('assert');
const { server } = require('../server');
let base, n = 0, pass = 0; const tests = [];
const t = (name, f) => tests.push([name, f]);
const post = async (ev, raw) => { const r = await fetch(base + '/decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw !== undefined ? raw : JSON.stringify(ev) }); return { status: r.status, body: await r.json() }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- event builders ----
const TS = m => { const d = new Date(Date.UTC(2026, 11, 10, 22, 0, 0) + m * 60000); return d.toISOString().slice(0, 19) + '+06:00'; };
const CUST = id => ({ id, segment: 'SALARIED', age_band: '26-35', account_age_days: 900, last_active_days: 1, avg_monthly_out: 30000, home_geo: 'Dhaka' });
function nightOf(rules, { accounts = [['A-1', 'C-1', 100000], ['A-2', 'C-2', 5000]], cap = 2, gap = 300 } = {}) {
  const sid = 'T-' + (++n) + '-' + Date.now();
  let seq = 0;
  const ev = (type, m, extra = {}) => ({ session_id: sid, seq: ++seq, type, ts: TS(m), received_at: TS(m), ...extra });
  const start = ev('SESSION_START', 0, { config: { night_start: TS(0), night_end: TS(300), hold_capacity_per_hour: cap, gap_timeout_ms: gap,
    accounts: accounts.map(([account_id, customer_id, balance]) => ({ account_id, customer_id, balance })),
    rules: { version: 'v1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: rules.map((text, i) => ({ id: 'R' + (i + 1), priority: (i + 1) * 10, enabled: true, text })) } } });
  const transfer = (m, amount, extra = {}) => ev('TRANSFER', m, { customer: CUST('C-1'), account_id: 'A-1', amount, rail: 'NPSB', device_id: 'D-1', geo: 'Dhaka',
    counterparty: { account_id: 'X-9', bank: 'B', name: 'Payee', first_seen: '2026-01-01' }, ...extra });
  return { sid, ev, start, transfer, setSeq: s => { seq = s; } };
}
const HOLD_BIG = 'If the amount is 20000 Taka or more, hold it for the analysts as mule activity and keep checking the rest.';
const DECLINE_FREEZE = 'If the amount is 70000 Taka or more, decline it as an account takeover, freeze the account, and don\'t check any further rules.';

t('duplicate returns the first answer, even after the rules change', async () => {
  const N = nightOf([HOLD_BIG]);
  assert.strictEqual((await post(N.start)).status, 200);
  const tr = N.transfer(1, 25000);
  const first = await post(tr);
  assert.strictEqual(first.body.decision, 'HOLD');
  await post(N.ev('RULES_UPDATE', 2, { rules: { version: 'v2', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] } }));
  const dup = await post({ ...tr, received_at: TS(9) });                          // same event, later network time
  assert.deepStrictEqual(dup, first);
  const changed = await post({ ...tr, amount: 1 });
  assert.deepStrictEqual(changed, { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
});
t('out of order: a later seq waits for the earlier one', async () => {
  const N = nightOf([]); await post(N.start);
  const a = N.transfer(1, 60000), b = N.transfer(2, 60000);        // only one fits in 100000
  const [rb, ra] = await Promise.all([post(b), sleep(80).then(() => post(a))]);
  assert.strictEqual(ra.body.decision, 'APPROVE'); assert.strictEqual(ra.body.balance_after, 40000);
  assert.deepStrictEqual(rb.body.reason_codes, ['INSUFFICIENT_FUNDS']);   // decided after seq 2, in seq order
});
t('lost event: given up after the gap timeout, its late copy is STALE_SEQ', async () => {
  const N = nightOf([]); await post(N.start);
  const lost = N.transfer(1, 100), later = N.transfer(2, 100);
  const t0 = Date.now(); const r = await post(later);
  assert(Date.now() - t0 >= 250, 'should have waited for the gap timeout');
  assert.strictEqual(r.body.decision, 'APPROVE');
  assert.deepStrictEqual(await post(lost), { status: 409, body: { error: 'STALE_SEQ' } });
});
t('rush: 30 concurrent withdrawals never overdraw', async () => {
  const N = nightOf([]); await post(N.start);
  const evs = Array.from({ length: 30 }, (_, i) => N.transfer(1 + i / 10, 7000));
  const rs = await Promise.all(evs.map(e => post(e)));
  const ok = rs.filter(r => r.body.decision === 'APPROVE').length;
  assert.strictEqual(ok, 14);                                       // 14 * 7000 = 98000 <= 100000
  assert.strictEqual(Math.min(...rs.map(r => r.body.balance_after)), 2000);
});
t('hold capacity per Dhaka hour: the 3rd HOLD in the hour becomes APPROVE', async () => {
  const N = nightOf([HOLD_BIG], { cap: 2 }); await post(N.start);
  const d = [];
  for (const m of [1, 2, 3, 61]) d.push((await post(N.transfer(m, 20000))).body);
  assert.deepStrictEqual(d.map(x => x.decision), ['HOLD', 'HOLD', 'APPROVE', 'HOLD']);
  assert.deepStrictEqual(d[2].reason_codes, ['HOLD_CAPACITY_EXCEEDED']); assert.deepStrictEqual(d[2].matched_rules, ['R1']);
});
t('freeze: DECLINE with freeze, then ACCOUNT_FROZEN; money in still credited', async () => {
  const N = nightOf([DECLINE_FREEZE]); await post(N.start);
  const r = (await post(N.transfer(1, 80000))).body;
  assert.strictEqual(r.decision, 'DECLINE'); assert.deepStrictEqual(r.actions, [{ type: 'FREEZE', account_id: 'A-1' }]); assert.strictEqual(r.balance_after, 100000);
  const r2 = (await post(N.transfer(2, 10))).body;
  assert.deepStrictEqual([r2.decision, r2.reason_codes, r2.matched_rules, r2.actions], ['DECLINE', ['ACCOUNT_FROZEN'], [], []]);
  const sal = (await post(N.ev('SALARY_CREDIT', 3, { customer: CUST('C-1'), account_id: 'A-1', amount: 500, source: 'ACME' }))).body;
  assert.deepStrictEqual([sal.decision, sal.balance_after], ['APPROVE', 100500]);
});
t('analyst verdicts: FRAUD releases a hold and marks the payee; LEGIT on internal credits the receiver', async () => {
  const N = nightOf([HOLD_BIG, 'If the payee has been confirmed as a fraudster by the analysts, decline it as mule activity and don\'t check any further rules.'], { cap: 5 });
  await post(N.start);
  const h = (await post(N.transfer(1, 30000))).body; assert.strictEqual(h.balance_after, 70000);
  await post(N.ev('ANALYST_VERDICT', 2, { ref_seq: 2, verdict: 'FRAUD' }));
  const next = (await post(N.transfer(3, 100))).body;              // same payee X-9 is now a confirmed fraudster
  assert.strictEqual(next.decision, 'DECLINE'); assert.strictEqual(next.facts['counterparty.confirmed_fraud'], true);
  assert.strictEqual(next.balance_after, 100000);                  // hold released
  const internal = (await post(N.transfer(4, 25000, { rail: 'INTERNAL', counterparty: { account_id: 'A-2', bank: 'BCB', name: 'Friend', first_seen: null } }))).body;
  assert.strictEqual(internal.decision, 'HOLD', JSON.stringify(internal));
  await post(N.ev('ANALYST_VERDICT', 5, { ref_seq: 5, verdict: 'LEGIT' }));
  await post(N.ev('ANALYST_VERDICT', 6, { ref_seq: 5, verdict: 'FRAUD' }));   // already resolved: no money effect
  const a2 = (await post(N.ev('TRANSFER', 7, { customer: CUST('C-2'), account_id: 'A-2', amount: 30000, rail: 'NPSB', device_id: 'D-2', geo: 'Dhaka', counterparty: { account_id: 'X-1', bank: 'B', name: 'P', first_seen: '2026-01-01' } }))).body;
  assert.strictEqual(a2.decision, 'HOLD', JSON.stringify(a2)); assert.strictEqual(a2.balance_after, 0);   // 5000 + 25000 credited by LEGIT
});
t('AI unavailable: the uncompilable rule is left out, the rest of the ruleset still runs', async () => {
  const N = nightOf(['If the customer\'s risk score is more than 80, decline it as an account takeover and don\'t check any further rules.', HOLD_BIG]);
  assert.strictEqual((await post(N.start)).body.decision, 'ACK');
  const r = (await post(N.transfer(1, 25000))).body;
  assert.deepStrictEqual([r.decision, r.matched_rules], ['HOLD', ['R2']]);
});
t('strict mode (NW_PARTIAL=off): 422, duplicate gets the same 422, the night runs on the default', async () => {
  process.env.NW_PARTIAL = 'off';
  try {
    const N = nightOf(['If the customer\'s risk score is more than 80, decline it as an account takeover and don\'t check any further rules.']);
    assert.deepStrictEqual(await post(N.start), { status: 422, body: { error: 'COMPILATION_FAILED' } });
    assert.deepStrictEqual(await post(N.start), { status: 422, body: { error: 'COMPILATION_FAILED' } });
    const r = (await post(N.transfer(1, 100))).body;
    assert.deepStrictEqual([r.decision, r.reason_codes], ['APPROVE', ['NONE']]);
  } finally { delete process.env.NW_PARTIAL; }
});
t('validation: every 400 code, and a 400 does not take the seq', async () => {
  const N = nightOf([]); await post(N.start);
  const good = N.transfer(1, 100);
  const e400 = async (ev, code, raw) => assert.deepStrictEqual(await post(ev, raw), { status: 400, body: { error: code } }, code);
  await e400(null, 'MALFORMED_JSON', '{not json');
  await e400(null, 'MALFORMED_JSON', '[1,2]');
  await e400({ ...good, amount: null }, 'MISSING_FIELD');
  const { geo, ...noGeo } = good; await e400(noGeo, 'MISSING_FIELD');
  await e400({ ...good, amount: 0 }, 'INVALID_FIELD');
  await e400({ ...good, amount: 10.5 }, 'INVALID_FIELD');
  await e400({ ...good, rail: 'SWIFT' }, 'INVALID_FIELD');
  await e400({ ...good, ts: '2026-12-10 22:00:00' }, 'INVALID_FIELD');
  await e400({ ...good, ts: '2026-02-30T22:00:00+06:00' }, 'INVALID_FIELD');
  await e400({ ...good, counterparty: { account_id: 'X', bank: 'B', name: 'N' } }, 'MISSING_FIELD');
  await e400({ ...good, type: 'WIRE' }, 'UNKNOWN_TYPE');
  await e400({ ...good, session_id: 'nope' }, 'UNKNOWN_SESSION');
  await e400({ ...good, account_id: 'A-404' }, 'UNKNOWN_ACCOUNT');
  await e400({ ...good, rail: 'INTERNAL', counterparty: { account_id: 'A-404', bank: 'B', name: 'N', first_seen: null } }, 'UNKNOWN_ACCOUNT');
  const r = await post(good);                                      // the seq was never taken by the invalid ones
  assert.strictEqual(r.body.decision, 'APPROVE');
});
t('non-money events: plain ACK, no facts', async () => {
  const N = nightOf([]); await post(N.start);
  const r = await post(N.ev('LOGIN', 1, { customer: CUST('C-1'), device_id: 'D', geo: 'Dhaka', success: true }));
  assert.deepStrictEqual(r, { status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } });
});
t('isolation: two nights with the same account ids do not share balances', async () => {
  const A = nightOf([]), B = nightOf([]);
  await post(A.start); await post(B.start);
  await post(A.transfer(1, 90000));
  assert.strictEqual((await post(B.transfer(1, 90000))).body.balance_after, 10000);
});
t('empty accounts list returns 400 UNKNOWN_ACCOUNT rather than 500 INTERNAL', async () => {
  const N = nightOf([], { accounts: [] });
  assert.strictEqual((await post(N.start)).status, 200);
  assert.deepStrictEqual(await post(N.transfer(1, 100)), { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });
});

(async () => {
  await new Promise(r => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const [name, f] of tests) { try { await f(); pass++; } catch (e) { console.log('FAIL', name, '-', e.message); process.exitCode = 1; } }
  console.log(`${pass}/${tests.length} service tests passed`);
  server.close();
})();
