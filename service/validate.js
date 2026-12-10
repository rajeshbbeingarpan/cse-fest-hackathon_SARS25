'use strict';
// Request validation (Problem Statement 7 and 8.4). Throws VError(code) -> HTTP 400 {"error": code}.
// Each invalid test event has exactly one problem, so the order of checks only has to be sensible:
// envelope first, then the type, then the type's own fields.

class VError extends Error { constructor(code) { super(code); this.code = code; } }
const fail = code => { throw new VError(code); };

const TYPES = new Set(['ANALYST_VERDICT', 'BENEFICIARY_ADD', 'BILL_PAY', 'CARD_TXN', 'DEVICE_CHANGE', 'LOGIN', 'MFS_CASHOUT',
  'PASSWORD_RESET', 'REMITTANCE_IN', 'RULES_UPDATE', 'SALARY_CREDIT', 'SESSION_END', 'SESSION_START', 'SIM_SWAP', 'TRANSFER']);
const MONEY_IN = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
const MONEY_OUT = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);
const SEGMENTS = ['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL'];
const AGE_BANDS = ['18-25', '26-35', '36-45', '46-59', '60+'];
const RAILS = ['NPSB', 'BEFTN', 'RTGS', 'INTERNAL'];

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function get(o, k) {                         // required: absent or null -> MISSING_FIELD
  if (!(k in o) || o[k] === null) fail('MISSING_FIELD');
  return o[k];
}
const str = (o, k) => { const v = get(o, k); if (typeof v !== 'string') fail('INVALID_FIELD'); return v; };
const int = (o, k, min = -Infinity) => { const v = get(o, k); if (!Number.isInteger(v) || v < min) fail('INVALID_FIELD'); return v; };
const bool = (o, k) => { const v = get(o, k); if (typeof v !== 'boolean') fail('INVALID_FIELD'); return v; };
const oneOf = (o, k, list) => { const v = get(o, k); if (!list.includes(v)) fail('INVALID_FIELD'); return v; };
const obj = (o, k) => { const v = get(o, k); if (!isObj(v)) fail('INVALID_FIELD'); return v; };

// YYYY-MM-DDTHH:MM:SS+06:00, a real calendar time
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
function tsSeconds(s) {
  const m = typeof s === 'string' && TS_RE.exec(s);
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || d.getUTCHours() !== +m[4] || d.getUTCMinutes() !== +m[5] || d.getUTCSeconds() !== +m[6]) return null;
  return ms / 1000 - 6 * 3600;
}
const ts = (o, k) => { const v = get(o, k); const s = tsSeconds(v); if (s === null) fail('INVALID_FIELD'); return s; };
function date(v) {
  const m = typeof v === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
function optText(o, k) { if (k in o && o[k] !== null && typeof o[k] !== 'string') fail('INVALID_FIELD'); }

function customer(e) {
  const c = obj(e, 'customer');
  str(c, 'id'); oneOf(c, 'segment', SEGMENTS); oneOf(c, 'age_band', AGE_BANDS);
  int(c, 'account_age_days', 0); int(c, 'last_active_days', 0); int(c, 'avg_monthly_out', 0); str(c, 'home_geo');
}
const amount = e => int(e, 'amount', 1);

function config(e) {
  const c = obj(e, 'config');
  const start = ts(c, 'night_start'), end = ts(c, 'night_end');
  if (end < start) fail('INVALID_FIELD');
  int(c, 'hold_capacity_per_hour', 0); int(c, 'gap_timeout_ms', 0);
  const accts = get(c, 'accounts');
  if (!Array.isArray(accts)) fail('INVALID_FIELD');
  const seen = new Set();
  for (const a of accts) {
    if (!isObj(a)) fail('INVALID_FIELD');
    const id = str(a, 'account_id'); str(a, 'customer_id'); int(a, 'balance', 0);
    if (seen.has(id)) fail('INVALID_FIELD'); seen.add(id);
  }
  ruleset(c, 'rules');
}
function ruleset(o, k) {
  const r = obj(o, k);
  const d = obj(r, 'default'); str(d, 'decision'); str(d, 'reason');
  const rules = get(r, 'rules'); if (!Array.isArray(rules)) fail('INVALID_FIELD');
  for (const x of rules) { if (!isObj(x)) fail('INVALID_FIELD'); str(x, 'id'); int(x, 'priority'); bool(x, 'enabled'); str(x, 'text'); }
}

const FIELDS = {
  SESSION_START: e => config(e),
  SESSION_END: () => {},
  RULES_UPDATE: e => ruleset(e, 'rules'),
  ANALYST_VERDICT: e => { int(e, 'ref_seq', 1); oneOf(e, 'verdict', ['FRAUD', 'LEGIT']); },
  BENEFICIARY_ADD: e => { customer(e); const b = obj(e, 'beneficiary'); str(b, 'account_id'); str(b, 'bank'); str(b, 'name'); },
  BILL_PAY: e => { customer(e); str(e, 'account_id'); amount(e); str(e, 'biller_category'); },
  CARD_TXN: e => { customer(e); str(e, 'account_id'); amount(e); str(e, 'card_id');
    const m = obj(e, 'merchant'); str(m, 'id'); str(m, 'category'); str(m, 'country'); oneOf(e, 'entry_mode', ['ONLINE', 'POS']); },
  DEVICE_CHANGE: e => { customer(e); str(e, 'old_device_id'); str(e, 'new_device_id'); },
  LOGIN: e => { customer(e); str(e, 'device_id'); str(e, 'geo'); bool(e, 'success'); },
  MFS_CASHOUT: e => { customer(e); str(e, 'account_id'); amount(e); str(e, 'agent_id'); str(e, 'geo'); optText(e, 'memo'); },
  PASSWORD_RESET: e => { customer(e); str(e, 'device_id'); str(e, 'method'); },
  REMITTANCE_IN: e => { customer(e); str(e, 'account_id'); amount(e); str(e, 'source_country'); },
  SALARY_CREDIT: e => { customer(e); str(e, 'account_id'); amount(e); str(e, 'source'); },
  SIM_SWAP: e => customer(e),
  TRANSFER: e => {
    customer(e); str(e, 'account_id'); amount(e); oneOf(e, 'rail', RAILS); str(e, 'device_id'); str(e, 'geo');
    const cp = obj(e, 'counterparty'); str(cp, 'account_id'); str(cp, 'bank'); str(cp, 'name');
    if (!('first_seen' in cp)) fail('MISSING_FIELD');                       // the key is required, null is allowed
    if (cp.first_seen !== null && !date(cp.first_seen)) fail('INVALID_FIELD');
    optText(e, 'memo');
  },
};

// body: parsed JSON (anything). Returns the event. Session/account checks need state and live in the night.
function validate(body) {
  if (!isObj(body)) fail('MALFORMED_JSON');
  str(body, 'session_id');
  int(body, 'seq', 1);
  const type = get(body, 'type');
  if (typeof type !== 'string') fail('INVALID_FIELD');
  const t = ts(body, 'ts'), r = ts(body, 'received_at');
  if (!TYPES.has(type)) fail('UNKNOWN_TYPE');
  if (r < t) fail('INVALID_FIELD');                                         // received_at is never earlier than ts
  FIELDS[type](body);
  return body;
}

module.exports = { validate, VError, MONEY_IN, MONEY_OUT, tsSeconds };
