'use strict';
// Live accuracy test of the LLM compiler. Reads keys from .env (GEMINI_API_KEY, GROQ_API_KEY, ANTHROPIC_API_KEY).
//   Pick one provider: NW_PROVIDERS=gemini npm run test:llm    NW_PROVIDERS=groq npm run test:llm
const C = require('../src/compiler');
const { defaultLLM, activeProviders } = require('../src/llm');
const { CASES, canon } = require('./cases');
(async () => {
  if (!activeProviders().length) { console.log('no LLM key set (GEMINI_API_KEY / GROQ_API_KEY / ANTHROPIC_API_KEY): skipping live test'); return; }
  console.log('providers in order:', activeProviders().map(p => p.providerName).join(' -> '));
  let ok = 0; const times = [];
  const size = Number(process.env.NW_TEST_BATCH) || 3;                  // rules per ruleset, like a real night
  const groups = []; for (let k = 0; k < CASES.length; k += size) groups.push(CASES.map((c, i) => [i, c]).slice(k, k + size));
  await Promise.all(groups.map(async g => {
    const t0 = Date.now();
    const set = { default: { decision: 'APPROVE', reason: 'NONE' }, rules: g.map(([i, [text]]) => ({ id: 'R' + i, priority: i, enabled: true, text })) };
    try {
      const out = await C.compileRuleset(set, defaultLLM);
      times.push(Date.now() - t0);
      g.forEach(([i, [text, when, then]], k) => {
        const r = out.rules[k];
        const good = JSON.stringify(canon(r.when)) === JSON.stringify(canon(when)) && JSON.stringify(r.then) === JSON.stringify(then.then) && r.stop === then.stop;
        if (good) ok++; else console.log(`WRONG #${i}: ${text.slice(0, 70)}...\n  got:  ${JSON.stringify(r.when)} ${JSON.stringify(r.then)} stop=${r.stop}\n  want: ${JSON.stringify(when)}`);
      });
    } catch (e) { times.push(Date.now() - t0); console.log(`FAILED rules ${g.map(x => x[0])}: ${e.message.slice(0, 300)}`); }
  }));
  times.sort((a, b) => a - b);
  console.log(`compiled by fast path: ${C.stats.fast}, by LLM: ${C.stats.llm}`);
  console.log(`${ok}/${CASES.length} correct; ruleset compile latency median ${times[times.length >> 1]} ms, max ${times[times.length - 1]} ms`);
  if (ok !== CASES.length) process.exitCode = 1;
})();
