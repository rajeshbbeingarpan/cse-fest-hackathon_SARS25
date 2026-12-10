'use strict';
// Compile one rule text and show what it became and which path compiled it.
//   npm run try -- "If the amount is 50000 Taka or more, hold it as mule activity and keep checking the rest."
const { fastParse } = require('../src/fastparse');
const { compileRuleset, stats } = require('../src/compiler');
const { defaultLLM, activeProviders } = require('../src/llm');

const text = process.argv.slice(2).join(' ').trim();
if (!text) { console.log('usage: npm run try -- "<rule text in English>"'); process.exit(1); }
(async () => {
  const fast = fastParse(text);
  console.log(fast ? 'fast path: parsed' : `fast path: declined (${fastParse.lastReason}) -> asking the AI (${activeProviders().map(p => p.providerName).join(', ') || 'no key set'})`);
  const t0 = Date.now();
  try {
    const out = await compileRuleset({ default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'R-1', priority: 1, enabled: true, text }] }, defaultLLM);
    const r = out.rules[0];
    console.log(`compiled in ${Date.now() - t0} ms by ${stats.fast ? 'the fast path' : 'the AI'}:`);
    console.log(JSON.stringify({ when: r.when, then: r.then, stop: r.stop }, null, 2));
  } catch (e) { console.log(`COMPILATION FAILED after ${Date.now() - t0} ms (the service would answer 422): ${e.message}`); }
})();
