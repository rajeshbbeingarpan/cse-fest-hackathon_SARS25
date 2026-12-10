'use strict';
// English rule text -> compiled rule { when, then:{decision,reason,freeze}, stop }.
//  - The OUTCOME (decision / reason / freeze / stop) is read deterministically: the desk always uses fixed words
//    for it (Rule Language 1.7), so the LLM's outcome is overridden whenever the text is unambiguous.
//  - The CONDITION comes from the LLM, then is checked by guards (numbers, windows, quoted strings, enums, types).
//    A failed hard guard retries the LLM with the error as feedback, inside one time budget per ruleset.
//  - Each rule is compiled in parallel and cached by its exact text (in memory, optionally on disk), and
//    concurrent nights asking for the same text share one in-flight call.
const fs = require('fs');
const { FEATURES, BUILTINS, EVENT_FIELDS } = require('./keywords');
const { fastParse } = require('./fastparse');

const OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing'];
const DEC = ['APPROVE', 'HOLD', 'DECLINE'];
const REASONS = ['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM', 'CARD_TESTING', 'DORMANT_REACTIVATION', 'NONE'];
const EVENT_TYPES = ['ANALYST_VERDICT', 'BENEFICIARY_ADD', 'BILL_PAY', 'CARD_TXN', 'DEVICE_CHANGE', 'LOGIN', 'MFS_CASHOUT',
  'PASSWORD_RESET', 'REMITTANCE_IN', 'RULES_UPDATE', 'SALARY_CREDIT', 'SESSION_END', 'SESSION_START', 'SIM_SWAP', 'TRANSFER'];
// Published enums: may be said in plain words, so their values need not appear in the text.
const ENUMS = {
  'event.type': EVENT_TYPES,
  'event.rail': ['NPSB', 'BEFTN', 'RTGS', 'INTERNAL'],
  'event.customer.segment': ['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL'],
  'event.customer.age_band': ['18-25', '26-35', '36-45', '46-59', '60+'],
  'event.entry_mode': ['ONLINE', 'POS'],
  'event.verdict': ['FRAUD', 'LEGIT'],
};
const NUMERIC = new Set(['event.amount', 'event.customer.account_age_days', 'event.customer.last_active_days',
  'event.customer.avg_monthly_out', 'event.ref_seq', 'account.balance', 'txn.hour', 'txn.amount_pct_of_monthly_avg',
  'counterparty.first_seen_days', 'counterparty.mins_since_beneficiary_add']);
const BOOLEAN = new Set(['event.success', 'txn.geo_is_home', 'counterparty.is_new', 'counterparty.confirmed_fraud']);
const STRING_FEATURES = new Set(['f.last_memo', 'f.last_out_memo', 'f.last_reset_method', 'f.new_device']);
function factType(f) {
  if (NUMERIC.has(f)) return 'number';
  if (BOOLEAN.has(f)) return 'boolean';
  if (f.startsWith('f.')) return STRING_FEATURES.has(f) ? 'string' : FEATURES[f] ? 'number' : null;
  if (f.startsWith('event.') && EVENT_FIELDS.includes(f.slice(6))) return 'string';
  return null;
}
const INTRINSIC = { 'f.dev_big_60m': [10000], 'f.small_card_10m': [100] };   // constants inside a feature's own definition

// ---------- prompt ----------
const KEYNAME = { 'account_id': 'account', 'customer.id': 'customer', 'card_id': 'card', 'device_id': 'device', 'counterparty.account_id': 'payee account' };
const TNAME = { TRANSFER: 'transfers', MFS_CASHOUT: 'MFS cash-outs', CARD_TXN: 'card payments', BILL_PAY: 'bill payments', LOGIN: 'logins',
  SIM_SWAP: 'SIM swaps', DEVICE_CHANGE: 'device changes', PASSWORD_RESET: 'password resets' };
const FILTER_DESC = { 'f.dev_big_60m': ' with amount at least 10000', 'f.dev_fail_30m': ' that FAILED (success false)', 'f.failed_25m': ' that FAILED',
  'f.out_new_sum_90m': ' to never-paid payees (first_seen null)', 'f.small_card_10m': ' with amount at most 100',
  'f.mins_since_fail': ' that FAILED', 'f.mins_since_login': ' that SUCCEEDED' };
function describe(name, s) {
  const what = s.types.map(t => TNAME[t] || t).join(' or ') + (FILTER_DESC[name] || (name.startsWith('f.failed_logins_') ? ' that FAILED' : ''));
  const key = `of the same ${KEYNAME[s.key] || s.key}`;
  const win = s.win == null ? '' : ` in the ${s.win} minutes before this event`;
  const cur = s.win == null ? '' : s.cur ? '; the CURRENT event ALSO counts' : '; current event does NOT count';
  switch (s.agg) {
    case 'count': return `number of earlier ${what} ${key}${win}${cur}`;
    case 'sum': return `sum of amount over earlier ${what} ${key}${win}${cur}`;
    case 'max': return `largest amount among earlier ${what} ${key}${win}${cur}`;
    case 'distinct': return `number of different ${s.field} among earlier ${what} ${key}${win}${cur}`;
    case 'minsSince': return `whole minutes since the latest earlier ${what.replace(/s( |$)/, '$1')} ${key}`;
    case 'latestField': return `the ${s.field} of the latest earlier ${what} ${key}`;
  }
}

let PROMPT;
function buildPrompt() {
  if (PROMPT) return PROMPT;
  const feats = Object.entries(FEATURES).map(([k, s]) => `${k} — ${describe(k, s)}`).join('\n');
  const built = Object.entries(BUILTINS).map(([k, d]) => `${k} — ${d}`).join('\n');
  PROMPT = `You compile spoken bank fraud rules (English) into exact JSON. Each rule text is compiled on its own. Output ONLY JSON, no prose, no code fences.

OUTPUT for one rule (the examples below show one rule each): {"when":<cond>,"then":{"decision":"APPROVE|HOLD|DECLINE","reason":"ACCOUNT_TAKEOVER|MULE_ACTIVITY|SOCIAL_ENGINEERING_SCAM|CARD_TESTING|DORMANT_REACTIVATION|NONE","freeze":bool},"stop":bool}
cond := {"fact":KEYWORD,"op":OP,"value":V} | {"all":[cond,...]} | {"any":[cond,...]} | {"not":cond}
OP: eq neq gt gte lt lte in not_in contains_any is_missing   (is_missing: "value":null; in/not_in/contains_any: value is an array)

KEYWORDS ("fact" must be exactly one of these):
1) event fields, "event." + one of: ${EVENT_FIELDS.join(', ')}
   enums: rail NPSB|BEFTN|RTGS|INTERNAL; customer.segment STUDENT|SALARIED|BUSINESS|ELDERLY|EXPAT_FAMILY|GENERAL;
   customer.age_band 18-25|26-35|36-45|46-59|60+; entry_mode ONLINE|POS; verdict FRAUD|LEGIT;
   type ${EVENT_TYPES.join('|')} (transfer=TRANSFER, MFS cash-out=MFS_CASHOUT, card payment=CARD_TXN, bill payment=BILL_PAY,
   salary credit=SALARY_CREDIT, incoming remittance=REMITTANCE_IN, login=LOGIN, SIM swap=SIM_SWAP, device change=DEVICE_CHANGE,
   password reset=PASSWORD_RESET, beneficiary add=BENEFICIARY_ADD, analyst verdict=ANALYST_VERDICT)
2) built-in facts:
${built}
3) features (the window, the key and whether the CURRENT event counts all matter — pick the one that matches every detail):
${feats}
"outgoing payments" ALWAYS means transfers, MFS cash-outs, card payments and bill payments together -> f.out_* / f.mins_since_out.
If the text reads something NOT defined above (a risk score, a field not listed, a window the table does not have such as
"failed logins in the 15 minutes before"), use the fact "unknown.<short_name>". NEVER substitute a nearby window or keyword.

HOW THE DESK SPEAKS (always):
- Numbers are digits, exact: copy them exactly. Open text values are in double quotes: copy them exactly (case, spaces, Bangla).
- Plain words for enums: "sent by RTGS" -> event.rail eq "RTGS"; "elderly customers" -> event.customer.segment eq "ELDERLY";
  "aged 60 or more" -> event.customer.age_band eq "60+"; "made online" -> event.entry_mode eq "ONLINE".
- "X or more"/"at least X" = gte; "X or less"/"no more than X" = lte; "more than X" = gt; "less than X" = lt.
- "is not equal to"/"is something other than" = neq. "is one of" = in; "is none of" = not_in (also one-element lists).
  "contains any of these, ignoring case" = contains_any. "is missing or null" = is_missing.
- "it is not the case that ..." = {"not": <the whole group it covers>}.
- "both A and B" / "all of these" / "three things: ..." = all. "either A or B" / "any one of these" = any. Keep the nesting exactly as said.
- Empty groups: "all of an empty list of conditions ... always true" = {"all":[]}; "any of an empty list ... never true" = {"any":[]};
  "one of an empty list of values, which is never true" = {"op":"in","value":[]}; "none of an empty list" = {"op":"not_in","value":[]}.
- Types are strict. true/false are booleans, null is null. "the number 1" -> 1 (integer); 'the string "7000"' -> "7000" (string),
  even if the fact holds another type: keep the type the text names.
- A payee "never paid before" / "new payee" = counterparty.is_new eq true. "SIM swapped N minutes ago or less" = f.mins_since_sim_swap lte N.
- Outcome: approve it / hold it / decline it; reasons "as an account takeover" | "as mule activity" | "as a social engineering scam" |
  "as card testing" | "as a dormant reactivation" | "with no fraud reason" (NONE). freeze true ONLY if "freeze the account" is said.
  stop true if "don't check any further rules", false if "keep checking the rest".
- Encode every part of the condition and nothing else. Do not add checks; the text decides, even if it looks like a mistake.

EXAMPLES
text: If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.
json: {"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}
text: If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.
json: {"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}
text: Approve it with no fraud reason and keep checking the rest when it is not the case that both the memo contains any of these, ignoring case: "gift", "lottery" and the customer is one of these segments: elderly customers.
json: {"when":{"not":{"all":[{"fact":"event.memo","op":"contains_any","value":["gift","lottery"]},{"fact":"event.customer.segment","op":"in","value":["ELDERLY"]}]}},"then":{"decision":"APPROVE","reason":"NONE","freeze":false},"stop":false}`;
  return PROMPT;
}

// ---------- validation ----------
const isScalar = v => ['number', 'string', 'boolean'].includes(typeof v);
const knownFact = f => typeof f === 'string' && (f.startsWith('event.') || !!FEATURES[f] || !!BUILTINS[f] || f.startsWith('unknown.'));
function validateCond(c, depth = 0) {
  if (!c || typeof c !== 'object' || Array.isArray(c) || depth > 12) throw new Error('bad condition shape');
  const keys = ['all', 'any', 'not'].filter(k => k in c);
  if (keys.length > 1) throw new Error('condition mixes ' + keys.join('/'));
  if (c.all !== undefined || c.any !== undefined) {
    const a = c.all !== undefined ? c.all : c.any;
    if (!Array.isArray(a)) throw new Error('all/any must be an array');
    a.forEach(x => validateCond(x, depth + 1)); return;
  }
  if (c.not !== undefined) return validateCond(c.not, depth + 1);
  if (!knownFact(c.fact)) throw new Error('unknown fact ' + JSON.stringify(c.fact) + ' (use unknown.<name> for things the table does not define)');
  if (!OPS.includes(c.op)) throw new Error('bad op ' + c.op);
  if (['in', 'not_in', 'contains_any'].includes(c.op)) {
    if (!Array.isArray(c.value) || !c.value.every(isScalar)) throw new Error(`${c.op} needs an array of scalars`);
  } else if (c.op === 'is_missing') c.value = null;
  else if (!isScalar(c.value)) throw new Error(`${c.op} on ${c.fact} needs a scalar value`);
}
function validateRule(r) {
  if (!r || typeof r !== 'object') throw new Error('rule is not an object');
  validateCond(r.when);
  if (!r.then || !DEC.includes(r.then.decision) || !REASONS.includes(r.then.reason)) throw new Error('bad then');
  if (typeof r.stop !== 'boolean') throw new Error('bad stop');
  r.then = { decision: r.then.decision, reason: r.then.reason, freeze: r.then.decision === 'DECLINE' && r.then.freeze === true };
}

// ---------- deterministic outcome ----------
const stripQuoted = t => String(t).replace(/"[^"]*"|“[^”]*”/g, '""');
const REASON_WORDS = [[/account takeover/i, 'ACCOUNT_TAKEOVER'], [/mule activity/i, 'MULE_ACTIVITY'], [/social engineering scam/i, 'SOCIAL_ENGINEERING_SCAM'],
  [/card testing/i, 'CARD_TESTING'], [/dormant reactivation/i, 'DORMANT_REACTIVATION'], [/no fraud reason/i, 'NONE']];
function readOutcome(text) {
  const t = stripQuoted(text);
  const decs = new Set();
  for (const m of t.matchAll(/\b(approve|hold|decline)\b/gi)) decs.add(m[1].toUpperCase());
  const reasons = REASON_WORDS.filter(([re]) => re.test(t)).map(([, r]) => r);
  const stopT = /further rules/i.test(t), stopF = /keep checking/i.test(t);
  return {
    decision: decs.size === 1 ? [...decs][0] : null,
    reason: reasons.length === 1 ? reasons[0] : null,
    freeze: /\bfreez(e|es|ing)\b[^.]*\baccount\b/i.test(t),
    stop: stopT !== stopF ? stopT : null,
  };
}

// ---------- guards ----------
const signedNums = s => (String(s).match(/-?\d+/g) || []).map(Number);
const unsignedNums = s => (String(s).match(/\d+/g) || []).map(Number);
const quotedIn = text => [...String(text).matchAll(/"([^"]*)"|“([^”]*)”/g)].map(m => m[1] !== undefined ? m[1] : m[2]);
function leaves(c, out = []) {
  if (c.all || c.any) (c.all || c.any).forEach(x => leaves(x, out));
  else if (c.not) leaves(c.not, out);
  else out.push(c);
  return out;
}
const windowOf = f => { const m = /^f\..*_(\d+)m(_inc)?$/.exec(f); return m ? Number(m[1]) : null; };
// hard: definitely wrong -> retry. soft: suspicious -> retry if time allows, otherwise accept.
function check(text, rule) {
  const hard = [], soft = [];
  const tSigned = signedNums(text), tUnsigned = unsignedNums(text), tQuoted = quotedIn(text);
  const used = new Set();
  for (const l of leaves(rule.when)) {
    const vals = Array.isArray(l.value) ? l.value : l.op === 'is_missing' ? [] : [l.value];
    const ft = factType(l.fact);
    for (const v of vals) {
      if (typeof v === 'number') {
        if (!tSigned.includes(v) && !tUnsigned.includes(v)) hard.push(`value ${v} for ${l.fact} does not appear in the text`);
        used.add(Math.abs(v));
      } else if (typeof v === 'string') {
        const enumOk = ENUMS[l.fact] && ENUMS[l.fact].includes(v);
        if (!enumOk && !tQuoted.includes(v)) hard.push(`string ${JSON.stringify(v)} for ${l.fact} is not a quoted value in the text${ENUMS[l.fact] ? ' nor one of ' + ENUMS[l.fact].join('|') : ''}`);
        unsignedNums(v).forEach(n => used.add(n));
      }
      if (ft && typeof v !== ft && !(typeof v === 'boolean' && /\b(true|false)\b/i.test(text))) {
        const named = typeof v === 'string' ? /\bthe (string|text)\b/i.test(text) : typeof v === 'number' ? /\bthe number\b/i.test(text) : false;
        if (!named) hard.push(`${l.fact} holds a ${ft} but the value ${JSON.stringify(v)} is a ${typeof v} and the text does not name that type`);
      }
    }
    const w = windowOf(l.fact);
    if (w != null) {
      if (!tUnsigned.includes(w)) hard.push(`${l.fact} has a ${w}-minute window but the text never says ${w}; if no feature has the window the text says, use unknown.<name>`);
      used.add(w);
    }
    (INTRINSIC[l.fact] || []).forEach(n => used.add(n));
  }
  // numbers of a thing the table does not define (unknown.*) are legitimately unused: don't push the model
  // towards substituting a nearby keyword for them
  const hasUnknown = leaves(rule.when).some(l => String(l.fact).startsWith('unknown.'));
  if (!hasUnknown) for (const n of unsignedNums(stripQuoted(text))) if (!used.has(n)) soft.push(`the number ${n} in the text is not used anywhere in the rule`);
  const valStrings = new Set(leaves(rule.when).flatMap(l => (Array.isArray(l.value) ? l.value : [l.value]).filter(v => typeof v === 'string')));
  for (const q of tQuoted) if (!valStrings.has(q)) soft.push(`the quoted text ${JSON.stringify(q)} is not used as a value`);
  return { hard, soft };
}

// ---------- cache ----------
const CACHE = new Map();       // text -> compiled { when, then, stop }
const INFLIGHT = new Map();    // text -> Promise
const CACHE_FILE = process.env.NW_CACHE_FILE || null;
if (CACHE_FILE) {
  try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')))) CACHE.set(k, v); } catch { /* no cache yet */ }
}
let saveTimer = null;
function persist() {
  if (!CACHE_FILE || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(CACHE_FILE, JSON.stringify(Object.fromEntries(CACHE)), () => {});
  }, 200);
}

// ---------- compile ----------
const clone = o => JSON.parse(JSON.stringify(o));
function parseJson(raw) {
  const s = String(raw).replace(/```(?:json)?/g, ''), i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i < 0 || j < i) throw new Error('no JSON object in the reply');
  return JSON.parse(s.slice(i, j + 1));
}

// Accepts one model answer for one text: applies the deterministic outcome, validates, runs the guards.
function judge(text, r) {
  const outcome = readOutcome(text);
  r = r && typeof r === 'object' ? r : {};
  r.then = r.then && typeof r.then === 'object' ? r.then : {};
  if (outcome.decision) r.then.decision = outcome.decision;
  if (outcome.reason) r.then.reason = outcome.reason;
  r.then.freeze = outcome.freeze;
  if (outcome.stop !== null) r.stop = outcome.stop;
  validateRule(r);
  const { hard, soft } = check(text, r);
  return { compiled: { when: r.when, then: r.then, stop: r.stop }, hard, soft };
}

// Compiles several texts with ONE request per round (free tiers limit requests per minute, not tokens);
// later rounds re-ask only the texts that failed, with the error as feedback. Returns Map text -> Promise.
function compileBatch(texts, llm, deadline) {
  const done = new Map();
  for (const t of texts) { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); done.set(t, { p, res, rej }); }
  (async () => {
    let pending = texts.slice();
    const feedback = new Map(), best = new Map(), lastErr = new Map();
    for (let round = 0; round < 4 && pending.length; round++) {
      const remaining = deadline - Date.now();
      if (remaining < 1000) break;
      const items = pending.map((text, i) => ({ i, text, ...(feedback.has(text) ? { your_previous_answer_was_wrong: feedback.get(text) } : {}) }));
      let reply;
      try {
        reply = parseJson(await llm(buildPrompt(), `Compile each of these ${items.length} rule texts. Reply {"rules":[{"i":<i>,"when":...,"then":...,"stop":...}, ...]} with one element per text.\n` + JSON.stringify(items), { timeoutMs: remaining - 200 }));
      } catch (e) {
        pending.forEach(t => lastErr.set(t, e));
        if (e.permanent) break;
        continue;
      }
      const arr = Array.isArray(reply.rules) ? reply.rules : (pending.length === 1 && reply.when ? [{ i: 0, ...reply }] : []);
      const next = [];
      pending.forEach((text, i) => {
        const r = arr.find(x => x && x.i === i) || (arr.length === pending.length ? arr[i] : null);
        try {
          if (!r) throw new Error('no answer was given for this text');
          const { compiled, hard, soft } = judge(text, r);
          if (!hard.length && !soft.length) { done.get(text).res(compiled); return; }
          if (!hard.length && (!best.has(text) || soft.length < best.get(text).n)) best.set(text, { compiled, n: soft.length });
          const issues = hard.length ? hard : soft;
          feedback.set(text, issues.join('; ')); lastErr.set(text, new Error(issues.join('; ')));
        } catch (e) { feedback.set(text, e.message); lastErr.set(text, e); }
        next.push(text);
      });
      pending = next;
    }
    for (const t of pending) {
      if (best.has(t)) done.get(t).res(best.get(t).compiled);
      else done.get(t).rej(lastErr.get(t) || new Error('out of time'));
    }
  })().catch(e => { for (const d of done.values()) d.rej(e); });
  return new Map([...done].map(([t, d]) => [t, d.p]));
}

// Deterministic parse first (no network, no quota). Used only when it is certain AND passes every guard cleanly.
const stats = { fast: 0, llm: 0 };
function tryFast(text) {
  if (process.env.NW_FASTPATH === 'off') return null;
  const r = fastParse(text);
  if (!r) return null;
  try {
    const { compiled, hard, soft } = judge(text, r);
    if (hard.length || soft.length) return null;
    stats.fast++;
    return compiled;
  } catch { return null; }
}

function compileTexts(texts, llm, deadline) {
  const out = new Map(), missing = [];
  for (const t of new Set(texts)) {
    if (CACHE.has(t)) out.set(t, Promise.resolve(CACHE.get(t)));
    else if (INFLIGHT.has(t)) out.set(t, INFLIGHT.get(t));        // another night is compiling the same text
    else {
      const fast = tryFast(t);
      if (fast) { CACHE.set(t, fast); persist(); out.set(t, Promise.resolve(fast)); }
      else missing.push(t);
    }
  }
  if (missing.length) {
    stats.llm += missing.length;
    for (const [t, p] of compileBatch(missing, llm, deadline)) {
      const q = p.then(c => { CACHE.set(t, c); persist(); return c; }).finally(() => INFLIGHT.delete(t));
      INFLIGHT.set(t, q); out.set(t, q);
    }
  }
  return out;
}

// ruleset (as received) -> compiled ruleset { version, default, rules:[{id,priority,enabled,when,then,stop}] }
// Throws { code: 'COMPILATION_FAILED' } -> answer 422. Disabled rules are never compiled (they are skipped anyway).
// partial: rules that could not be compiled in time are LEFT OUT instead of failing the whole ruleset (the result
// lists them in .skipped). A 422 costs every rule of the night; the rules the fast path declines are mostly ones that
// read something the table does not define, whose correct meaning is "never matches" - exactly what leaving them out gives.
async function compileRuleset(ruleset, llm, { budgetMs = Number(process.env.NW_COMPILE_BUDGET_MS) || 7000, partial = false } = {}) {
  const deadline = Date.now() + budgetMs;
  const enabled = (ruleset.rules || []).filter(r => r.enabled !== false);
  const promises = compileTexts(enabled.map(r => r.text), llm, deadline);
  const results = await Promise.allSettled(enabled.map(r => promises.get(r.text).then(clone)));
  const failed = results.map((x, i) => x.status === 'rejected' ? `${enabled[i].id}: ${x.reason && x.reason.message}` : null).filter(Boolean);
  if (failed.length) {
    stats.lastError = require('./llm').redact(failed.join(' | ')).slice(0, 500);
    if (!partial) { const e = new Error('COMPILATION_FAILED: ' + failed.join(' | ')); e.code = 'COMPILATION_FAILED'; throw e; }
  }
  return {
    version: ruleset.version,
    default: ruleset.default,
    rules: enabled.map((src, i) => results[i].status === 'fulfilled' ? { id: src.id, priority: src.priority, enabled: true, ...results[i].value } : null).filter(Boolean),
    skipped: failed,
  };
}

module.exports = { buildPrompt, compileRuleset, compileTexts, stats, validateRule, validateCond, check, readOutcome, CACHE };
