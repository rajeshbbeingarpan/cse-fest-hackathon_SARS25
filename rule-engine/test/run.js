'use strict';
const assert = require('assert');
const fs = require('fs');
const { prepare, evaluate } = require('../src/engine');
const { validateRule } = require('../src/compiler');
let pass = 0; const t = (n, f) => { try { f(); pass++; } catch (e) { console.log('FAIL', n, e.message); process.exitCode = 1; } };

// --- Night 0, seq 6, with R-2 compiled as in the Rule Language doc ---
const N0 = JSON.parse(fs.readFileSync(process.env.N0 || require('path').join(__dirname, '../../problem_set/Night_Watch_Night_0.json')));
const ev = N0.deliveries.map(d => d.event).sort((a, b) => a.seq - b.seq);
const R2 = { default: { decision: 'APPROVE', reason: 'NONE' }, rules: [
  { id: 'R-ATO-02', priority: 10, enabled: true, stop: true, then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
    when: { all: [{ fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 }, { fact: 'counterparty.is_new', op: 'eq', value: true },
      { any: [{ fact: 'event.amount', op: 'gte', value: 50000 }, { fact: 'f.out_count_10m', op: 'gte', value: 1 }] }] } },
  { id: 'R-ATO-03', priority: 20, enabled: true, stop: false, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' },
    when: { all: [{ fact: 'f.failed_logins_45m', op: 'gte', value: 2 }, { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 }] } }] };
R2.rules.forEach(validateRule);
t('night0 seq6', () => {
  const e6 = ev.find(e => e.seq === 6);
  const history = ev.filter(e => e.seq < 6 && !['RULES_UPDATE', 'SESSION_START'].includes(e.type));
  const r = evaluate(prepare(R2), { event: e6, history, balance: 80000, confirmedFraud: new Set() });
  const exp = N0.deliveries.find(d => d.event.seq === 6).body;
  assert.strictEqual(r.decision, exp.decision);
  assert.deepStrictEqual(r.reason_codes, exp.reason_codes);
  assert.deepStrictEqual(r.matched_rules, exp.matched_rules);
  assert.deepStrictEqual(r.facts, exp.facts);
  assert.strictEqual(r.freeze, false);
});

// --- operators / strict types ---
const mk = (when, over = {}) => ({ default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'X', priority: 1, enabled: true, stop: true, then: { decision: 'DECLINE', reason: 'NONE' }, when }] });
const E = { session_id: 's', seq: 5, type: 'TRANSFER', ts: '2026-12-10T23:20:00+06:00', account_id: 'A1', amount: 1000, rail: 'NPSB', device_id: 'D1', geo: 'Dhaka', memo: 'Cash জমি',
  customer: { id: 'C1', segment: 'GENERAL', age_band: '26-35', account_age_days: 10, last_active_days: 1, avg_monthly_out: 0, home_geo: 'Dhaka' },
  counterparty: { account_id: 'X1', bank: 'B', name: 'N', first_seen: '2026-12-01' } };
const run = (when, ev = E, hist = [], extra = {}) => evaluate(prepare(mk(when)), { event: ev, history: hist, balance: 5, confirmedFraud: new Set(), ...extra }).decision === 'DECLINE';
t('eq number vs bool', () => { assert(!run({ fact: 'counterparty.is_new', op: 'eq', value: 1 })); });
t('gt on bool false', () => { assert(!run({ fact: 'txn.geo_is_home', op: 'gt', value: 0 })); });
t('neq missing false; not(neq) true', () => { assert(!run({ fact: 'event.merchant.country', op: 'neq', value: 'BD' })); assert(run({ not: { fact: 'event.merchant.country', op: 'neq', value: 'BD' } })); });
t('not_in missing false', () => { assert(!run({ fact: 'event.merchant.country', op: 'not_in', value: ['BD'] })); });
t('in empty / not_in empty', () => { assert(!run({ fact: 'event.rail', op: 'in', value: [] })); assert(run({ fact: 'event.rail', op: 'not_in', value: [] })); });
t('contains_any ci + empty string', () => { assert(run({ fact: 'event.memo', op: 'contains_any', value: ['cash'] })); assert(run({ fact: 'event.memo', op: 'contains_any', value: [''] })); assert(!run({ fact: 'event.memo', op: 'contains_any', value: [] })); });
t('empty all true / empty any false', () => { assert(run({ all: [] })); assert(!run({ any: [] })); });
t('is_missing unknown', () => { assert(run({ fact: 'unknown.risk', op: 'is_missing', value: null })); assert(!run({ fact: 'unknown.risk', op: 'gte', value: 0 })); });
t('amount_pct avg 0 -> max(1,0)', () => { assert(run({ fact: 'txn.amount_pct_of_monthly_avg', op: 'eq', value: 100000 })); });
t('hour & first_seen_days', () => { assert(run({ fact: 'txn.hour', op: 'eq', value: 23 })); assert(run({ fact: 'counterparty.first_seen_days', op: 'eq', value: 9 })); });

// --- windows: inclusive both ends, current-excluded vs included ---
const H = (seq, type, ts, extra) => ({ seq, type, ts, customer: { id: 'C1' }, account_id: 'A1', ...extra });
t('window inclusive 10m', () => {
  const hist = [H(1, 'TRANSFER', '2026-12-10T23:10:00+06:00', { amount: 5 }), H(2, 'CARD_TXN', '2026-12-10T23:09:59+06:00', { amount: 5, card_id: 'K' })];
  assert(run({ fact: 'f.out_count_10m', op: 'eq', value: 1 }, E, hist));
  assert(run({ fact: 'f.out_sum_30m_inc', op: 'eq', value: 1000 + 5 + 5 }, E, hist));
  assert(run({ fact: 'f.out_sum_15m', op: 'eq', value: 10 }, E, hist));
});
t('missing key -> missing', () => { assert(run({ fact: 'f.card_30m', op: 'is_missing', value: null })); });
t('distinct typed', () => {
  const hist = [H(1, 'TRANSFER', '2026-12-10T23:19:00+06:00', { account_id: 'A9', counterparty: { account_id: 'X1' } }), H(2, 'TRANSFER', '2026-12-10T23:19:30+06:00', { account_id: 'A9', counterparty: { account_id: 'X1' } })];
  assert(run({ fact: 'f.senders_15m', op: 'eq', value: 2 }, E, hist));    // A9 + A1(current)
  assert(run({ fact: 'f.payers_60m', op: 'eq', value: 1 }, E, hist));     // current excluded
});
t('mins_since + last_memo', () => {
  const hist = [H(1, 'SIM_SWAP', '2026-12-10T23:00:30+06:00', {}), H(2, 'TRANSFER', '2026-12-10T23:05:00+06:00', { memo: 'hi' }), H(3, 'TRANSFER', '2026-12-10T23:06:00+06:00', {})];
  assert(run({ fact: 'f.mins_since_sim_swap', op: 'eq', value: 19 }, E, hist));
  assert(run({ fact: 'f.last_memo', op: 'is_missing', value: null }, E, hist));   // latest transfer has no memo
});
t('stop/priority/ties', () => {
  const rs = { default: { decision: 'APPROVE', reason: 'NONE' }, rules: [
    { id: 'b', priority: 1, enabled: true, stop: false, then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' }, when: { all: [] } },
    { id: 'a', priority: 1, enabled: true, stop: true, then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true }, when: { all: [] } },
    { id: 'c', priority: 2, enabled: true, stop: false, then: { decision: 'APPROVE', reason: 'NONE' }, when: { all: [] } },
    { id: 'd', priority: 0, enabled: false, stop: false, then: { decision: 'APPROVE', reason: 'NONE' }, when: { all: [] } }] };
  const r = evaluate(prepare(rs), { event: E, history: [], balance: 1, confirmedFraud: new Set() });
  assert.deepStrictEqual(r.matched_rules, ['a']); assert(r.freeze);
});
t('unlisted event fields are missing', () => {
  const ev = { ...E, risk_score: 99, seq: 5 };
  assert(!run({ fact: 'event.risk_score', op: 'gte', value: 0 }, ev));
  assert(run({ fact: 'event.risk_score', op: 'is_missing', value: null }, ev));
  assert(!run({ fact: 'event.seq', op: 'eq', value: 5 }, ev));
  assert(run({ fact: 'event.rail', op: 'eq', value: 'NPSB' }, ev));
});
t('facts: features/built-ins of enabled rules only, incl. rules after a stop', () => {
  const rs = { default: { decision: 'APPROVE', reason: 'NONE' }, rules: [
    { id: 'a', priority: 1, enabled: true, stop: true, then: { decision: 'HOLD', reason: 'NONE' }, when: { all: [] } },
    { id: 'b', priority: 2, enabled: true, stop: false, then: { decision: 'HOLD', reason: 'NONE' },
      when: { all: [{ fact: 'event.amount', op: 'gt', value: 0 }, { fact: 'unknown.risk', op: 'gt', value: 0 }, { fact: 'txn.hour', op: 'gt', value: 0 }, { fact: 'f.card_30m', op: 'gt', value: 0 }] } },
    { id: 'c', priority: 3, enabled: false, stop: false, then: { decision: 'HOLD', reason: 'NONE' }, when: { fact: 'f.bills_20m', op: 'gt', value: 0 } }] };
  const r = evaluate(prepare(rs), { event: E, history: [], balance: 1, confirmedFraud: new Set() });
  assert.deepStrictEqual(r.facts, { 'txn.hour': 23, 'f.card_30m': null });
});
t('severity policy: most severe matched decision, reasons in order, freeze from any DECLINE rule', () => {
  const rs = { default: { decision: 'APPROVE', reason: 'NONE' }, rules: [
    { id: 'r1', priority: 1, enabled: true, stop: false, then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true }, when: { all: [] } },
    { id: 'r2', priority: 2, enabled: true, stop: false, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, when: { all: [] } },
    { id: 'r3', priority: 3, enabled: true, stop: false, then: { decision: 'APPROVE', reason: 'NONE' }, when: { all: [] } }] };
  const r = evaluate(prepare(rs), { event: E, history: [], balance: 1, confirmedFraud: new Set() });
  assert.strictEqual(r.decision, 'DECLINE'); assert(r.freeze);
  assert.deepStrictEqual(r.reason_codes, ['MULE_ACTIVITY', 'ACCOUNT_TAKEOVER']);
  assert.deepStrictEqual(r.matched_rules, ['r1', 'r2', 'r3']);
});
console.log(pass, 'tests passed');
