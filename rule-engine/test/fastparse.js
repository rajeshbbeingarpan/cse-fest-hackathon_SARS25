'use strict';
// Fast-path parser: every parse it makes must be exactly right; declining (-> LLM) is allowed.
const { fastParse } = require('../src/fastparse');
const C = require('../src/compiler');
const { CASES, canon } = require('./cases');
const EXTRA = require('./cases-extra');
let parsed = 0, wrong = 0, declined = 0;
const verbose = process.argv.includes('-v');
for (const [i, [text, when, then]] of [...CASES, ...EXTRA].entries()) {
  const r = fastParse(text);
  if (!r) { declined++; if (verbose) console.log(`declined #${i}: ${fastParse.lastReason}\n   ${text.slice(0, 110)}`); continue; }
  parsed++;
  const ok = JSON.stringify(canon(r.when)) === JSON.stringify(canon(when)) && JSON.stringify(r.then) === JSON.stringify(then.then) && r.stop === then.stop;
  if (!ok) { wrong++; console.log(`WRONG #${i}: ${text}\n  got:  ${JSON.stringify(r.when)} ${JSON.stringify(r.then)} ${r.stop}\n  want: ${JSON.stringify(when)} ${JSON.stringify(then)}`); }
}
console.log(`fast path: ${parsed - wrong}/${CASES.length + EXTRA.length} parsed correctly, ${wrong} wrong, ${declined} declined (-> LLM)`);
if (wrong) process.exitCode = 1;
