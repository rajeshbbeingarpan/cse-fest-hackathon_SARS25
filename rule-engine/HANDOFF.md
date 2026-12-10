# Rule engine — handoff (Rafi's part)

Status 10 Dec, ~19:30: engine + evaluator + fast-path parser + LLM compiler. Offline: `npm test` (19 engine, 13 compiler, fast path 57/60 correct / 0 wrong / 3 declined).
Live LLM test: `npm run test:llm` (keys in rule-engine/.env, gitignored; 18 reworded rules covering every Rule Language 1.7 convention, sent as 6 rulesets of 3).
RESULT on free Gemini (gemini-3.5-flash first): **18/18 correct, median 2.3 s per ruleset**. Every failure seen so far was capacity
(free tier ~5 requests/min/model, 503 "high demand", gemini-3.5-flash-lite sometimes > 6 s), never a wrong translation.
Under back-to-back runs (12 requests/min) 3-6 of 18 rules timed out -> 422. Add GROQ_API_KEY (free) for a second quota pool.
The Anthropic key in .env has no credit (skipped automatically after its first "credit balance" error).

## API
```js
const { prepare, evaluate } = require('./src/engine');
const { compileRuleset } = require('./src/compiler');
const { defaultLLM } = require('./src/llm');         // first provider with a key: ANTHROPIC / GEMINI / GROQ / OPENROUTER (see llm.js)
const compiled = await compileRuleset(rulesetJson, defaultLLM); // throws e.code === 'COMPILATION_FAILED' -> answer 422
const p = prepare(compiled);                                        // once per ruleset
const r = evaluate(p, { event, history, balance, confirmedFraud }); // pipeline step 4, money-out events only
// r = { decision, reason_codes, matched_rules, freeze, facts, explanation }  (explanation: evidence string for the money-event response; add pipeline notes such as hold capacity)
```
- `history`: valid non-duplicate events already processed, seq order, ALL types (logins, SIM swaps, beneficiary adds...), excluding current.
- `balance`: available balance just before the event. `confirmedFraud`: Set of payee account ids with a FRAUD verdict.
- Steps 5-7 (hold capacity, freeze, ledger) are NOT here; use `r.freeze` for step 6.

## Compiler design
- **Fast path first** (src/fastparse.js, no network): strips the fixed outcome words, splits the condition with the desk's grouping words
  (both/either/all of these/N things/it is not the case), and finds each feature from the FEATURES table itself (event-type cues +
  aggregation + filter, then the window must select exactly ONE row). Anything uncertain -> declined -> LLM. A parse is used only if
  it also passes every guard with zero issues. Live suite: 16/18 rules by fast path, 1 LLM request instead of 6, 18/18 correct,
  median 54 ms. Test set: test/cases.js (golden) + test/cases-extra.js (42 phrasings not used while writing it). `NW_FASTPATH=off` disables it.
- ONE LLM request per ruleset (free tiers count requests, not tokens); a retry round re-asks only the rules that failed a guard. Disabled rules are never compiled.
- llm.js: every provider/model is a slot with its own quota, fastest first. Hedged: if no answer in NW_HEDGE_MS (2500) the next slot is raced; 429 rests a slot 60 s, 503 15 s; no-credit/bad-key slots are dropped. NW_LLM_DEBUG=1 logs every call.
- Whole ruleset bounded by `NW_COMPILE_BUDGET_MS` (default 7000) — under the 8 s request limit.
- Cache by exact rule text; concurrent nights share one in-flight call. Set `NW_CACHE_FILE=./rule-cache.json` to survive restarts.
- Outcome (decision/reason/freeze/stop) is read deterministically from the fixed outcome words and overrides the model.
- Guards → retry with the error as feedback: every number/quoted string in the rule must be in the text (enums may be plain words),
  a feature's window must be said in the text (catches "nearest window" substitution — undefined windows must be `unknown.*`),
  type mismatches only when the text names the type ("the number 1"). Unused numbers/quotes are soft: retried, then accepted.

## Engine semantics decided
- Decision when several rules match: **severity** (DECLINE > HOLD > APPROVE), from 10.2 step 6 wording ("ANY matched DECLINE rule
  has freeze"). reason_codes = distinct non-NONE reasons of matched rules in evaluation order. Switch: `NW_DECISION_POLICY=last|first`.
- `event.*` reads only fields listed in the keyword table; extra fields on the event (planted traps) read as missing.
- `facts` = every table feature/built-in read by an enabled rule (also rules after a stop), null when missing; no event.*, no unknown.*.

## For the service (not in this folder)
1. Duplicate RULES_UPDATE / SESSION_START must return the stored first answer (incl. 422).
2. Failed SESSION_START compile: night exists with NO rules (every event gets the default). Failed RULES_UPDATE: keep previous ruleset.

## Still open
- Grow test/cases-extra.js with any new phrasing seen; the fast path must stay at 0 wrong (declines are fine).
- Run `npm run test:llm` with a key; compare `NW_MODEL=claude-haiku-5-5` vs `claude-sonnet-5-5` on accuracy and latency.
- Confirm the multi-match policy with the organizers if possible.
