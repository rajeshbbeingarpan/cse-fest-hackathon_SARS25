# Night Watch rule engine: design

**In one line:** spoken English rules are compiled into exact rules **without trusting any single source**. A
deterministic parser handles what it is certain of, and an LLM handles the rest under verification. Each answer
then carries the evidence behind it.

Most solutions to this problem will send the rule text to a large model and trust what comes back. That breaks in
three ways that cost marks: the model **substitutes** a nearby keyword (a 15-minute window becomes the 20-minute
feature), it **coerces types** ("the number 1" becomes `true`), and it **times out or runs out of quota** in the
middle of a night, which turns a whole night into a 422. Every part of this design answers one of those three.

## 1. Where it sits

```mermaid
flowchart LR
  G[Grader] -->|POST /decide| S[Service: ordering, idempotency, ledger]
  S -->|SESSION_START / RULES_UPDATE| C[Compiler]
  S -->|money-out event + history| E[Evaluator]
  C -->|compiled ruleset| E
  E -->|decision, reasons, matched rules, facts, freeze, explanation| S
  S -->|steps 5-7: hold capacity, freeze, balance| G
```

The rule engine is pipeline **step 4** of Problem Statement §10.2, plus the compiler for the English rulesets. The
service around it owns ordering, duplicates, balances, hold capacity and analyst verdicts.

## 2. Compiler: certainty first, verification always

```mermaid
flowchart TD
  T[Rule text] --> K{Cache hit?<br/>exact text}
  K -->|yes| OUT[Compiled rule]
  K -->|no| F[Fast path parser<br/>deterministic, ~1 ms]
  F -->|certain| V1{Guards: zero issues?}
  V1 -->|yes| OUT
  F -->|unsure: declines| L[LLM, one request per ruleset]
  V1 -->|no| L
  L --> O[Outcome overwritten<br/>from the fixed words]
  O --> V2{Guards}
  V2 -->|hard issue| R[Retry with the error<br/>as feedback, same time budget]
  R --> L
  V2 -->|clean| OUT
  V2 -->|budget spent| X[422 COMPILATION_FAILED]
```

### 2.1 Fast path: a parser that is allowed to say "I don't know"
`src/fastparse.js`, no network:
1. Quoted values become tokens, and the four kinds of outgoing payment become one token.
2. **The outcome is read from its fixed words** ("decline it", "as mule activity", "freeze the account",
   "don't check any further rules") and removed.
3. The condition is split using the grouping words the desk is required to use: *both … and*, *either … or*,
   *all of these:*, *three things:*, *it is not the case that*.
4. **Each leaf becomes a feature by querying the keyword table itself.** Cue words give the event types, the
   aggregation (count / total / largest / different / minutes since / latest) and the filter (failed, ≥ 10000, …).
   The window number must then select **exactly one row** of the table. There is no hand-written rule per feature,
   so it cannot drift from the specification.
5. Every rule about ambiguity **declines**: zero or several candidate features, two comparisons in one leaf, a bare
   "and" that could join two conditions or sit inside one, and anything outside the table. A declined rule goes to
   the LLM.

Result: of 60 test phrasings (42 of them never seen while writing the parser), **57 are compiled correctly, 0 wrong
and 3 declined**. The 3 declined rules are the deliberate traps: things the table does not define, and a payee count
that does not say whether the current transfer counts.

### 2.2 LLM path: the model only has to get the condition right
- **Outcome taken from the text, not the model.** Decision, reason, freeze and stop use fixed words by convention
  (Rule Language §1.7), so they are read deterministically and override the model.
- **Guards (provenance checks).** Every value in the compiled rule must be traceable to the text:
  - every number appears in the text;
  - every string is a quoted value from the text or a published enum;
  - every feature's window is actually said in the text. This catches "nearest window" substitution: a window the
    table lacks must compile to `unknown.*`, which is read as missing, as §1.6.5 requires;
  - types may differ only when the text names the type ("the number 1", "the string "7000"").

  A failed guard sends the error back to the model as feedback, within the same time budget.
- **Budget:** the whole ruleset finishes inside `NW_COMPILE_BUDGET_MS` (7 s), under the 8 s request limit.

### 2.3 Running on free models without losing nights
`src/llm.js`:
- **Every provider/model pair is a slot with its own quota.** Free tiers limit *requests per model per minute*,
  so the compiler sends **one request per ruleset**. A retry round re-asks only the rules that failed.
- **Hedged racing:** if the preferred model has not answered in 2.5 s, the next slot is raced in parallel and the
  first good answer wins. A 429 rests a slot for 60 s, a 503 for 15 s, and dead keys are dropped.
- **Cache by exact text**, with in-flight sharing, so concurrent nights with the same rule make one call. It can be
  persisted with `NW_CACHE_FILE`.

## 3. Evaluator: the spec, literally

| Spec rule | How it is enforced |
|---|---|
| Missing fact → leaf false, *including* `neq` / `not_in`; `not` flips it | `leaf()` returns false before any operator runs; only `is_missing` sees missing |
| Strict types: booleans are not numbers | `eq`/`in` compare only same-type scalars; `gt…lte` require numbers on both sides |
| `contains_any`: NFC + lower-case, `""` matches any present string | `norm()` on both sides |
| "Anything the table does not define counts as missing" | `event.*` reads **only fields in the keyword table**; extra fields planted on events are ignored |
| Features see all history, even from before the rule existed | features are computed from the full night history at evaluation time, never incrementally |
| Window `[t−W, t]`, both ends included; minutes rounded down | `computeFeature()` |
| `facts` = every feature/built-in an enabled rule reads, null if missing | collected at `prepare()`, also for rules after a stop rule; never `event.*` |
| Several rules match | **most severe decision** (DECLINE > HOLD > APPROVE), reasons in evaluation order (see below) |

**Why severity.** §10.2 step 6 freezes when "the final decision is DECLINE and **any** matched DECLINE rule has
freeze". That wording only fits a decision aggregated over all matched rules. With "the last matched rule decides",
it would have said "the deciding rule". This is configurable (`NW_DECISION_POLICY=last|first`) in case the organizers
rule otherwise.

**Evidence-based explanation.** The `explanation` field (required, not scored) shows each matched rule with the
actual value of every condition and the threshold it met. For an `either`, only the branch that fired is shown:

> HOLD [ACCOUNT_TAKEOVER]. R-ATO-03 matched → HOLD as ACCOUNT_TAKEOVER: (f.failed_logins_45m = 2 (rule: ≥ 2) AND f.mins_since_sim_swap = 15 (rule: ≤ 60)).

## 4. How we know it works

| Check | Command | Result |
|---|---|---|
| Engine semantics (operators, types, windows, policy, traps) | `npm test` | 19/19 |
| Compiler (guards, retries, batching, cache, budget, fast path) | `npm test` | 13/13 |
| Fast path: never wrong, declining is allowed | `npm test` | 57/60 correct, **0 wrong**, 3 declined |
| Night 0 end to end (real rulesets, no AI) | `npm run night0` | all match |
| Live: 18 rewordings covering every §1.7 convention | `npm run test:llm` | 18/18 correct; 16 by the fast path, 1 LLM request, median 54 ms |
| One rule by hand | `npm run try -- "<text>"` | shows the compiled rule and which path compiled it |

## 5. Configuration

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` / `GROQ_API_KEY` / `ANTHROPIC_API_KEY` | none | LLM slots, used in that order of availability |
| `NW_PROVIDERS` | `anthropic,gemini,groq,openrouter` | restrict or reorder providers |
| `NW_GEMINI_MODELS` | `gemini-3.5-flash,gemini-3.5-flash-lite,gemini-flash-latest` | models, fastest first |
| `NW_COMPILE_BUDGET_MS` | 7000 | total compile time per ruleset |
| `NW_HEDGE_MS` | 2500 | when to race the next model |
| `NW_CACHE_FILE` | off | persist compiled rules across restarts |
| `NW_FASTPATH` | on | `off` sends every rule to the LLM |
| `NW_DECISION_POLICY` | severity | `last` / `first` |
