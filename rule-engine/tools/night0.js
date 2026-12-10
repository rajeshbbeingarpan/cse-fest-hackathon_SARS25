'use strict';
// Night 0 check: compile both real rulesets of P-03 (no AI allowed), evaluate the money event and
// compare with the expected response from Night_Watch_Night_0.json.
const path = require('path');
const N0 = require(path.join(__dirname, '../../problem_set/Night_Watch_Night_0.json'));
const { compileRuleset, stats } = require('../src/compiler');
const { prepare, evaluate } = require('../src/engine');

(async () => {
  const noAI = async () => { throw new Error('the AI should not be needed for Night 0'); };
  const ev = N0.deliveries.map(d => d.event).sort((a, b) => a.seq - b.seq);
  const start = ev.find(e => e.type === 'SESSION_START'), update = ev.find(e => e.type === 'RULES_UPDATE');
  await compileRuleset(start.config.rules, noAI);
  const r2 = await compileRuleset(update.rules, noAI);
  console.log(`compiled both rulesets: ${stats.fast} rules by the fast path, ${stats.llm} by the AI\n`);
  let bad = 0;
  for (const d of N0.deliveries.filter(x => ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'].includes(x.event.type))) {
    const e = d.event, history = ev.filter(x => x.seq < e.seq);
    const balance = start.config.accounts.find(a => a.account_id === e.account_id).balance;   // no earlier money events in P-03
    const r = evaluate(prepare(r2), { event: e, history, balance, confirmedFraud: new Set() });
    console.log(`seq ${e.seq} ${e.type} ${e.amount} Taka`);
    console.log('  explanation:', r.explanation);
    for (const k of ['decision', 'reason_codes', 'matched_rules', 'facts']) {
      const ok = JSON.stringify(r[k]) === JSON.stringify(d.body[k]); if (!ok) bad++;
      console.log(`  ${ok ? 'MATCH' : 'DIFF '} ${k.padEnd(14)} ${JSON.stringify(r[k])}${ok ? '' : '  expected ' + JSON.stringify(d.body[k])}`);
    }
  }
  console.log(bad ? `\n${bad} differences` : '\nall match');
  if (bad) process.exitCode = 1;
})();
