'use strict';
// Offline compiler tests: a scripted fake LLM, no network. The fast path is off except in its own test.
process.env.NW_FASTPATH = 'off';
const assert = require('assert');
const C = require('../src/compiler');
let pass = 0;
const tests = [];
const t = (n, f) => tests.push([n, f]);

const T1 = "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.";
const R1 = { when: { all: [{ fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 }, { fact: 'counterparty.is_new', op: 'eq', value: true },
  { any: [{ fact: 'event.amount', op: 'gte', value: 50000 }, { fact: 'f.out_count_10m', op: 'gte', value: 1 }] }] },
  then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true }, stop: true };
// fake LLM: replies[i] is returned on call i (a function gets the user message)
// fake LLM: replies[k] answers call k; an object is the answer for EVERY text in that batch request
const items = user => JSON.parse(user.slice(user.indexOf('\n') + 1));
const batch = r => user => JSON.stringify({ rules: items(user).map(it => ({ i: it.i, ...JSON.parse(JSON.stringify(r)) })) });
const scripted = (...replies) => { let i = 0; const f = async (sys, user) => { f.calls.push(user); const r = replies[Math.min(i++, replies.length - 1)]; return typeof r === 'function' ? r(user) : batch(r)(user); }; f.calls = []; return f; };
const rs = (...texts) => ({ version: 'v', default: { decision: 'APPROVE', reason: 'NONE' }, rules: texts.map((text, k) => ({ id: 'R' + k, priority: 10 * k, enabled: true, text })) });
let uniq = 0; const fresh = s => s + ' '.repeat(++uniq);   // defeat the text cache between tests

t('readOutcome: Night 0 phrasings', () => {
  assert.deepStrictEqual(C.readOutcome(T1), { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true, stop: true });
  assert.deepStrictEqual(C.readOutcome('If x, hold it for the analysts as an account takeover, and keep checking the rest.'), { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false, stop: false });
  assert.deepStrictEqual(C.readOutcome('Approve it with no fraud reason and keep checking the rest when the memo contains any of these, ignoring case: "hold", "decline"'), { decision: 'APPROVE', reason: 'NONE', freeze: false, stop: false });
});
t('compiles and overrides a wrong outcome from the model', async () => {
  const bad = JSON.parse(JSON.stringify(R1)); bad.then = { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }; bad.stop = false;
  const out = await C.compileRuleset(rs(fresh(T1)), scripted(bad));
  assert.deepStrictEqual(out.rules[0].then, R1.then); assert.strictEqual(out.rules[0].stop, true);
});
t('wrong number -> retry with feedback -> fixed', async () => {
  const wrong = JSON.parse(JSON.stringify(R1)); wrong.when.all[2].any[0].value = 5000;
  const llm = scripted(wrong, R1);
  const out = await C.compileRuleset(rs(fresh(T1)), llm);
  assert.strictEqual(llm.calls.length, 2); assert(/5000/.test(llm.calls[1]));
  assert.deepStrictEqual(out.rules[0].when, R1.when);
});
t('substituted window -> hard fail -> 422', async () => {
  const text = fresh('If the customer failed to log in 2 or more times in the 15 minutes before this event, hold it as an account takeover and keep checking the rest.');
  const sub = { when: { fact: 'f.failed_logins_20m', op: 'gte', value: 2 }, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false };
  await assert.rejects(C.compileRuleset(rs(text), scripted(sub), { budgetMs: 4000 }), e => e.code === 'COMPILATION_FAILED');
  const ok = { when: { fact: 'unknown.failed_logins_15m', op: 'gte', value: 2 }, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' }, stop: false };
  const out = await C.compileRuleset(rs(fresh(text)), scripted(sub, ok));
  assert.strictEqual(out.rules[0].when.fact, 'unknown.failed_logins_15m');
});
t('enum plain words accepted; invented strings rejected', () => {
  const text = 'If it was sent by RTGS and the memo contains any of these, ignoring case: "Cash", hold it as mule activity and keep checking the rest.';
  const good = { when: { all: [{ fact: 'event.rail', op: 'eq', value: 'RTGS' }, { fact: 'event.memo', op: 'contains_any', value: ['Cash'] }] }, then: {}, stop: false };
  assert.deepStrictEqual(C.check(text, good).hard, []);
  const bad = { when: { all: [{ fact: 'event.rail', op: 'eq', value: 'Rtgs' }, { fact: 'event.memo', op: 'contains_any', value: ['cash'] }] }, then: {}, stop: false };
  assert.strictEqual(C.check(text, bad).hard.length, 2);
});
t('strict types: "the number 1" allowed, silent coercion not', () => {
  const said = { when: { fact: 'counterparty.is_new', op: 'eq', value: 1 } };
  assert.deepStrictEqual(C.check('whether the payee is new equals the number 1', said).hard, []);
  assert.strictEqual(C.check('whether the payee is new equals 1', said).hard.length, 1);
  const s = { when: { fact: 'event.amount', op: 'eq', value: '7000' } };
  assert.deepStrictEqual(C.check('the amount equals the string "7000"', s).hard, []);
});
t('unused number is soft: accepted when the model cannot do better', async () => {
  const text = fresh('If the amount is 5000 or more and the customer is aged 60 or more, decline it as a social engineering scam and don\'t check any further rules.');
  const partial = { when: { fact: 'event.amount', op: 'gte', value: 5000 }, then: {}, stop: true };
  const llm = scripted(partial);
  const out = await C.compileRuleset(rs(text), llm, { budgetMs: 4000 });
  assert(llm.calls.length > 1, 'should retry on soft issues'); assert.deepStrictEqual(out.rules[0].when, partial.when);
});
t('cache + in-flight dedupe: one LLM call for many nights', async () => {
  const text = fresh(T1); let n = 0;
  const llm = async () => { n++; await new Promise(r => setTimeout(r, 50)); return JSON.stringify(R1); };
  await Promise.all([1, 2, 3].map(() => C.compileRuleset(rs(text), llm)));
  await C.compileRuleset(rs(text), llm);
  assert.strictEqual(n, 1);
});
t('one request per ruleset, disabled skipped, deadline respected', async () => {
  let slowCalls = 0; const slow = async (sys, user) => { slowCalls++; await new Promise(r => setTimeout(r, 300)); return batch(R1)(user); };
  const set = rs(fresh(T1), fresh(T1)); set.rules.push({ id: 'OFF', priority: 1, enabled: false, text: 'nonsense' });
  const t0 = Date.now(); const out = await C.compileRuleset(set, slow);
  assert(Date.now() - t0 < 550, 'rules should compile in one round'); assert.strictEqual(slowCalls, 1, 'one request per ruleset'); assert.deepStrictEqual(out.rules.map(r => r.id), ['R0', 'R1']);
  const hang = () => new Promise(() => {});
  const t1 = Date.now();
  await assert.rejects(C.compileRuleset(rs(fresh(T1)), (s, u, o) => Promise.race([hang(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), o.timeoutMs))]), { budgetMs: 1500 }));
  assert(Date.now() - t1 < 1700, 'must stay inside the budget');
});
t('batch retry re-asks only the failing rule', async () => {
  const wrong = JSON.parse(JSON.stringify(R1)); wrong.when.all[0].value = 61;
  const T2 = fresh('If the customer has failed to log in 2 or more times in the 45 minutes before this event, hold it as an account takeover and keep checking the rest.');
  const R2 = { when: { fact: 'f.failed_logins_45m', op: 'gte', value: 2 }, then: {}, stop: false };
  const llm = scripted(u => JSON.stringify({ rules: [{ i: 0, ...wrong }, { i: 1, ...R2 }] }), u => JSON.stringify({ rules: items(u).map(it => ({ i: it.i, ...R1 })) }));
  const out = await C.compileRuleset(rs(fresh(T1), T2), llm);
  assert.strictEqual(llm.calls.length, 2); assert.strictEqual(items(llm.calls[1]).length, 1);
  assert.deepStrictEqual(out.rules[0].when, R1.when); assert.deepStrictEqual(out.rules[1].when, R2.when);
});
t('fast path: Night 0 rules compile with no LLM call; unparseable text still goes to the LLM', async () => {
  process.env.NW_FASTPATH = 'on';
  try {
    const llm = scripted(R1);
    const out = await C.compileRuleset(rs(fresh(T1)), llm);
    assert.strictEqual(llm.calls.length, 0); assert.deepStrictEqual(out.rules[0].when, R1.when);
    assert.deepStrictEqual(out.rules[0].then, R1.then); assert.strictEqual(out.rules[0].stop, true);
    const risky = fresh("If the customer's risk score is more than 80, decline it as an account takeover and don't check any further rules.");
    const unk = { when: { fact: 'unknown.risk_score', op: 'gt', value: 80 }, then: {}, stop: true };
    const out2 = await C.compileRuleset(rs(risky), scripted(unk));
    assert.strictEqual(out2.rules[0].when.fact, 'unknown.risk_score');
  } finally { process.env.NW_FASTPATH = 'off'; }
});
t('garbage reply -> retry', async () => {
  const llm = scripted(() => 'sorry, I cannot', R1);
  const out = await C.compileRuleset(rs(fresh(T1)), llm);
  assert.deepStrictEqual(out.rules[0].when, R1.when);
});
t('empty ruleset compiles without calling the model', async () => {
  const out = await C.compileRuleset({ version: 'v', default: { decision: 'HOLD', reason: 'NONE' }, rules: [] }, async () => { throw new Error('called'); });
  assert.deepStrictEqual(out.rules, []);
});
t('llm failover: timeout does not permanently kill a slot; HTTP 401 does', async () => {
  const prev = { p: process.env.NW_PROVIDERS, k: process.env.GEMINI_API_KEY, m: process.env.NW_GEMINI_MODELS, f: global.fetch };
  process.env.NW_PROVIDERS = 'gemini';
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.NW_GEMINI_MODELS = 'm1,m2';
  const llmPath = require.resolve('../src/llm');
  delete require.cache[llmPath];
  const { defaultLLM, llmStatus } = require('../src/llm');
  let round = 0;
  global.fetch = async (url, init) => {
    const { model } = JSON.parse(init.body);
    if (round === 0 && model === 'm1') throw new DOMException('timed out', 'TimeoutError');
    if (round === 1 && model === 'm1') return { ok: true, json: async () => ({ choices: [{ message: { content: 'from-m1' } }] }) };
    if (round === 2 && model === 'm1') return { ok: false, status: 401, text: async () => 'bad key' };
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'from-' + model } }] }) };
  };
  try {
    assert.strictEqual(await defaultLLM('s', 'u'), 'from-m2');
    assert.strictEqual(llmStatus().slots.find(s => s.name === 'gemini/m1').dead, false);
    round = 1;
    assert.strictEqual(await defaultLLM('s', 'u'), 'from-m1');
    round = 2;
    assert.strictEqual(await defaultLLM('s', 'u'), 'from-m2');
    assert.strictEqual(llmStatus().slots.find(s => s.name === 'gemini/m1').dead, true);
  } finally {
    delete require.cache[llmPath];
    global.fetch = prev.f;
    for (const [envKey, val] of [['NW_PROVIDERS', prev.p], ['GEMINI_API_KEY', prev.k], ['NW_GEMINI_MODELS', prev.m]]) {
      if (val === undefined) delete process.env[envKey]; else process.env[envKey] = val;
    }
  }
});

(async () => {
  for (const [n, f] of tests) { try { await f(); pass++; } catch (e) { console.log('FAIL', n, '-', e.message); process.exitCode = 1; } }
  console.log(pass + '/' + tests.length, 'compiler tests passed');
})();
