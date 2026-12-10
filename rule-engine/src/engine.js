'use strict';
const { FEATURES, BUILTINS, OUT_TYPES, EVENT_FIELDS } = require('./keywords');
const EVENT_FIELD_SET = new Set(EVENT_FIELDS);

// ---------- helpers ----------
const tsCache = new WeakMap();
function tsec(e) {
  let v = tsCache.get(e);
  if (v === undefined) { v = Date.parse(e.ts) / 1000; tsCache.set(e, v); }
  return v;
}
function getPath(obj, path) {
  let cur = obj;
  for (const p of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = cur[p];
  }
  return cur === null ? undefined : cur;
}
const present = v => v !== undefined && v !== null;
const idOf = v => JSON.stringify([typeof v, v]);   // values of different types differ
const isMoneyOut = e => OUT_TYPES.includes(e.type);

// ---------- features ----------
// history: valid, non-duplicate events already processed, in seq order (NOT including `cur`).
function computeFeature(name, spec, cur, history) {
  const keyVal = getPath(cur, spec.key);
  if (!present(keyVal)) return undefined;                       // current has no key -> missing
  const t = tsec(cur);
  const lo = spec.win == null ? -Infinity : t - spec.win * 60;
  const qualifies = e => spec.types.includes(e.type) && getPath(e, spec.key) === keyVal && (!spec.filter || spec.filter(e));
  const inWin = e => { const s = tsec(e); return s >= lo && s <= t; };

  if (spec.agg === 'minsSince' || spec.agg === 'latestField') {
    let last = null;
    for (const e of history) if (qualifies(e) && (!last || e.seq > last.seq)) last = e;
    if (!last) return undefined;
    if (spec.agg === 'minsSince') return Math.floor((t - tsec(last)) / 60);
    const v = getPath(last, spec.field);
    return present(v) ? v : undefined;
  }

  const pool = history.filter(e => qualifies(e) && inWin(e));
  if (spec.cur && qualifies(cur)) pool.push(cur);
  switch (spec.agg) {
    case 'count': return pool.length;
    case 'sum': return pool.reduce((s, e) => { const a = getPath(e, spec.field); return typeof a === 'number' ? s + a : s; }, 0);
    case 'max': {
      let m;
      for (const e of pool) { const a = getPath(e, spec.field); if (typeof a === 'number' && (m === undefined || a > m)) m = a; }
      return m;
    }
    case 'distinct': {
      const s = new Set();
      for (const e of pool) { const a = getPath(e, spec.field); if (present(a)) s.add(idOf(a)); }
      return s.size;
    }
  }
  return undefined;
}

// ---------- built-ins ----------
const dhakaDay = s => Math.floor((s + 6 * 3600) / 86400);
function computeBuiltin(name, ctx) {
  const e = ctx.event;
  const out = isMoneyOut(e), tr = e.type === 'TRANSFER';
  switch (name) {
    case 'account.balance': return out && typeof ctx.balance === 'number' ? ctx.balance : undefined;
    case 'txn.hour': return out ? new Date((tsec(e) + 6 * 3600) * 1000).getUTCHours() : undefined;
    case 'txn.geo_is_home': return out && present(e.geo) && present(e.customer && e.customer.home_geo) ? e.geo === e.customer.home_geo : undefined;
    case 'txn.amount_pct_of_monthly_avg':
      return out && typeof e.amount === 'number' ? Math.floor(e.amount * 100 / Math.max(1, e.customer.avg_monthly_out || 0)) : undefined;
    case 'counterparty.is_new': return tr ? !present(e.counterparty && e.counterparty.first_seen) : undefined;
    case 'counterparty.first_seen_days': {
      if (!tr || !present(e.counterparty && e.counterparty.first_seen)) return undefined;
      const [y, m, d] = e.counterparty.first_seen.split('-').map(Number);
      return dhakaDay(tsec(e)) - Math.floor(Date.UTC(y, m - 1, d) / 86400000);
    }
    case 'counterparty.confirmed_fraud':
      return tr ? !!(ctx.confirmedFraud && ctx.confirmedFraud.has(e.counterparty.account_id)) : undefined;
    case 'counterparty.mins_since_beneficiary_add': {
      if (!tr) return undefined;
      let last = null;
      for (const h of ctx.history)
        if (h.type === 'BENEFICIARY_ADD' && getPath(h, 'customer.id') === e.customer.id &&
            getPath(h, 'beneficiary.account_id') === e.counterparty.account_id && (!last || h.seq > last.seq)) last = h;
      return last ? Math.floor((tsec(e) - tsec(last)) / 60) : undefined;
    }
  }
  return undefined;
}

// ---------- fact lookup ----------
function getFact(name, ctx, memo) {
  if (memo && memo.has(name)) return memo.get(name);
  let v;
  // Only event fields the keyword table defines. Events may carry extra unlisted fields (e.g. a planted
  // "risk_score"); a rule naming one reads a missing fact (Rule Language 1.4 / 1.6.5, Problem Statement 7.2).
  if (name.startsWith('event.')) v = EVENT_FIELD_SET.has(name.slice(6)) ? getPath(ctx.event, name.slice(6)) : undefined;
  else if (name.startsWith('f.')) { const s = FEATURES[name]; v = s ? computeFeature(name, s, ctx.event, ctx.history) : undefined; }
  else if (BUILTINS[name]) v = computeBuiltin(name, ctx);
  else v = undefined;                                           // not in table -> missing
  if (v === null) v = undefined;
  if (memo) memo.set(name, v);
  return v;
}

// ---------- operators ----------
const typ = v => typeof v;  // number | string | boolean
const sameType = (a, b) => typ(a) === typ(b) && ['number', 'string', 'boolean'].includes(typ(a));
const norm = s => s.normalize('NFC').toLowerCase();
function leaf(c, ctx, memo) {
  const f = getFact(c.fact, ctx, memo), val = c.value;
  if (c.op === 'is_missing') return f === undefined;
  if (f === undefined) return false;
  switch (c.op) {
    case 'eq': return sameType(f, val) && f === val;
    case 'neq': return sameType(f, val) && f !== val;
    case 'gt': case 'gte': case 'lt': case 'lte':
      if (typ(f) !== 'number' || typ(val) !== 'number') return false;
      return c.op === 'gt' ? f > val : c.op === 'gte' ? f >= val : c.op === 'lt' ? f < val : f <= val;
    case 'in': return Array.isArray(val) && val.some(x => sameType(f, x) && f === x);
    case 'not_in': return Array.isArray(val) && !val.some(x => sameType(f, x) && f === x);
    case 'contains_any': {
      if (typ(f) !== 'string' || !Array.isArray(val)) return false;
      const nf = norm(f);
      return val.some(x => typ(x) === 'string' && nf.includes(norm(x)));
    }
  }
  return false;
}
function evalCond(c, ctx, memo) {
  if (c.all) return c.all.every(x => evalCond(x, ctx, memo));
  if (c.any) return c.any.some(x => evalCond(x, ctx, memo));
  if (c.not) return !evalCond(c.not, ctx, memo);
  return leaf(c, ctx, memo);
}
function collectFacts(c, set) {
  if (c.all || c.any) (c.all || c.any).forEach(x => collectFacts(x, set));
  else if (c.not) collectFacts(c.not, set);
  // facts echoes table features/built-ins only: never event.* (spec 8.2); names outside the table are left out.
  else if (c.fact && (FEATURES[c.fact] || BUILTINS[c.fact])) set.add(c.fact);
}

// ---------- ruleset ----------
// compiled ruleset: { default:{decision,reason}, rules:[{id,priority,enabled,when,then,stop}] }
function prepare(compiled) {
  const rules = compiled.rules.filter(r => r.enabled !== false)
    .sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const factNames = new Set();
  rules.forEach(r => collectFacts(r.when, factNames));
  return { default: compiled.default, rules, factNames: [...factNames] };
}

// policy: how several matched rules combine. NOT specified in the contest docs -> configurable.
// Default 'severity' (DECLINE > HOLD > APPROVE among matched rules): Problem Statement 10.2 step 6 freezes when
// "the final decision is DECLINE and ANY matched DECLINE rule has freeze" -- wording that only fits a decision
// aggregated over the matched set, not one taken from a single deciding rule.
const POLICY = { decision: process.env.NW_DECISION_POLICY || 'severity' /* 'severity' | 'last' | 'first' */ };
const SEV = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

// ctx: { event, history, balance, confirmedFraud:Set }
function evaluate(prepared, ctx) {
  const memo = new Map();
  const matched = [];
  for (const r of prepared.rules) {
    if (evalCond(r.when, ctx, memo)) {
      matched.push(r);
      if (r.stop) break;
    }
  }
  let decision, reasons;
  if (!matched.length) { decision = prepared.default.decision; reasons = [prepared.default.reason]; }
  else {
    let win;
    if (POLICY.decision === 'severity') win = matched.reduce((a, b) => SEV[b.then.decision] > SEV[a.then.decision] ? b : a);
    else if (POLICY.decision === 'first') win = matched[0];
    else win = matched[matched.length - 1];
    decision = win.then.decision;
    reasons = [];
    for (const r of matched) if (r.then.reason !== 'NONE' && !reasons.includes(r.then.reason)) reasons.push(r.then.reason);
    if (!reasons.length) reasons = ['NONE'];
  }
  const facts = {};
  for (const n of prepared.factNames) { const v = getFact(n, ctx, memo); facts[n] = v === undefined ? null : v; }
  const freeze = decision === 'DECLINE' && matched.some(r => r.then.decision === 'DECLINE' && r.then.freeze === true);
  const explanation = explain(prepared, matched, decision, reasons, freeze, ctx, memo);
  return { decision, reason_codes: reasons, matched_rules: matched.map(r => r.id), freeze, facts, explanation };
}

// ---------- explanation: the evidence, not a summary ----------
// Every matched rule is shown with each condition, the value this event actually had and the threshold it met,
// so a reader can check the decision by hand. Built only from the compiled rule and the computed facts.
const OP_TXT = { eq: '=', neq: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', in: 'in', not_in: 'not in', contains_any: 'contains any of', is_missing: 'is missing' };
const show = v => v === undefined ? 'missing' : JSON.stringify(v);
function evidence(c, ctx, memo) {
  if (c.all) return c.all.length ? '(' + c.all.map(x => evidence(x, ctx, memo)).join(' AND ') + ')' : '(always true)';
  if (c.any) {
    const hit = c.any.filter(x => evalCond(x, ctx, memo));       // only the branches that made it true
    return hit.length ? '(' + hit.map(x => evidence(x, ctx, memo)).join(' OR ') + ')' : '(never true)';
  }
  if (c.not) return `NOT ${describe(c.not, ctx, memo)}`;
  const v = getFact(c.fact, ctx, memo);
  return c.op === 'is_missing' ? `${c.fact} is missing` : `${c.fact} = ${show(v)} (rule: ${OP_TXT[c.op]} ${JSON.stringify(c.value)})`;
}
function describe(c, ctx, memo) {   // a NOT's child is false: show its values without claiming they matched
  if (c.all || c.any) return '(' + (c.all || c.any).map(x => describe(x, ctx, memo)).join(c.all ? ' AND ' : ' OR ') + ')';
  if (c.not) return `NOT ${describe(c.not, ctx, memo)}`;
  return `${c.fact} = ${show(getFact(c.fact, ctx, memo))} (rule: ${OP_TXT[c.op]} ${JSON.stringify(c.value)})`;
}
function explain(prepared, matched, decision, reasons, freeze, ctx, memo) {
  if (!matched.length) return `${decision}: no rule matched (${prepared.rules.length} checked), so the ruleset default applies (${prepared.default.decision}, ${prepared.default.reason}).`;
  const parts = matched.map(r => `${r.id} matched → ${r.then.decision}${r.then.reason !== 'NONE' ? ' as ' + r.then.reason : ''}${r.then.freeze ? ' + freeze' : ''}: ${evidence(r.when, ctx, memo)}${r.stop ? '; stop' : ''}`);
  const why = matched.length > 1 && POLICY.decision === 'severity' ? ` (most severe of ${matched.length} matched rules)` : '';
  return `${decision}${freeze ? ' and FREEZE' : ''} [${reasons.join(', ')}]${why}. ` + parts.join('. ') + '.';
}

module.exports = { prepare, evaluate, getFact, computeFeature, getPath, POLICY };
