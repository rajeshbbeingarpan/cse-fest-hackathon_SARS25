'use strict';
// Deterministic "fast path" compiler for the desk's English (Rule Language 1.7). No network, ~0 ms.
// It is deliberately conservative: anything it is not sure about returns null and the caller uses the LLM.
//   1. quoted values -> tokens; the four-kinds "outgoing payments" enumeration -> one token
//   2. the outcome (fixed words) is read and removed
//   3. the condition is split with the grouping words the desk always uses (both/either/all of these/N things/not)
//   4. each leaf -> fact + operator + value. Features are found from the FEATURES table itself: cue words give the
//      event types, the aggregation and the filter; the window number then has to select exactly one row.
const { FEATURES } = require('./keywords');

const OUT = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const ENUM_WORDS = {
  'event.rail': { npsb: 'NPSB', beftn: 'BEFTN', rtgs: 'RTGS', internal: 'INTERNAL' },
  'event.customer.segment': { student: 'STUDENT', students: 'STUDENT', salaried: 'SALARIED', business: 'BUSINESS', elderly: 'ELDERLY',
    'expat family': 'EXPAT_FAMILY', 'expat-family': 'EXPAT_FAMILY', expat_family: 'EXPAT_FAMILY', general: 'GENERAL' },
  'event.entry_mode': { online: 'ONLINE', pos: 'POS', 'point of sale': 'POS', 'point-of-sale': 'POS' },
  'event.verdict': { fraud: 'FRAUD', legit: 'LEGIT', legitimate: 'LEGIT' },
};
const EVENT_TYPE_WORDS = { transfer: 'TRANSFER', 'mfs cash-out': 'MFS_CASHOUT', 'mfs cashout': 'MFS_CASHOUT', 'cash-out': 'MFS_CASHOUT', 'card payment': 'CARD_TXN', 'bill payment': 'BILL_PAY',
  login: 'LOGIN', 'sim swap': 'SIM_SWAP', 'device change': 'DEVICE_CHANGE', 'password reset': 'PASSWORD_RESET', 'beneficiary add': 'BENEFICIARY_ADD',
  'salary credit': 'SALARY_CREDIT', 'incoming remittance': 'REMITTANCE_IN', 'analyst verdict': 'ANALYST_VERDICT' };
const AGE_BANDS = ['18-25', '26-35', '36-45', '46-59', '60+'];
const NUM_WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6 };
const FILTER_CAT = { 'f.dev_big_60m': 'big', 'f.dev_fail_30m': 'failed', 'f.failed_25m': 'failed', 'f.out_new_sum_90m': 'newpayee',
  'f.small_card_10m': 'small', 'f.mins_since_fail': 'failed', 'f.mins_since_login': 'success' };
for (const n of [20, 30, 45, 60]) FILTER_CAT[`f.failed_logins_${n}m`] = 'failed';

class Unsure extends Error {}
const unsure = m => { throw new Unsure(m); };

// ---------- 1. normalisation ----------
function normalise(text) {
  const quotes = [];
  let s = String(text).replace(/[‘’]/g, "'").replace(/"([^"]*)"|“([^”]*)”/g, (_, a, b) => { quotes.push(a !== undefined ? a : b); return ` q${quotes.length - 1}q `; });
  s = s.toLowerCase().replace(/\s+/g, ' ');
  // the four kinds of outgoing payment, said in brackets or inline, singular or plural
  s = s.replace(/\(?\s*(?:an? )?transfers?, (?:an? )?mfs cash-?outs?, (?:an? )?card payments?,? (?:or|and) (?:an? )?bill payments?\s*\)?/g, ' outkinds ');
  // asides that sit between commas inside one leaf: ", counting this one," -> "(counting this one)"
  s = s.replace(/,\s*((?:not )?(?:counting|including|excluding) (?:this|the current)(?: one| transfer| payment| event| cash-?out| card payment)?)\s*(,|(?=\s(?:is|was|are|have|has|went|reached|made)\b))/g, ' ($1) ');
  s = s.replace(/,?\s*which is (?:never|always) true/g, '');
  s = s.replace(/,\s*((?:in|during) the (?:last |past )?\d+ minutes? (?:before|prior to) this(?: one| event| payment| transaction| transfer)?)\s*,/g, ' $1 ');
  return { s: s.replace(/\s+/g, ' ').trim(), quotes };
}

// ---------- 2. outcome ----------
const REASONS = [['account takeover', 'ACCOUNT_TAKEOVER'], ['mule activity', 'MULE_ACTIVITY'], ['social engineering scam', 'SOCIAL_ENGINEERING_SCAM'],
  ['card testing', 'CARD_TESTING'], ['dormant reactivation', 'DORMANT_REACTIVATION']];
function takeOutcome(s) {
  const dec = [...s.matchAll(/\b(approve|hold|decline) it\b/g)];
  if (dec.length !== 1) unsure('decision words');
  const then = { decision: dec[0][1].toUpperCase(), reason: null, freeze: false };
  let stop = null;
  const cut = [];
  const grab = (re, f) => { const ms = [...s.matchAll(re)]; if (ms.length > 1) unsure('repeated outcome part'); if (ms.length) { cut.push([ms[0].index, ms[0][0].length]); f(ms[0]); } };
  grab(/(?:,? ?(?:and |so |then )*)?\b(?:approve|hold|decline) it(?: for (?:the )?analysts?(?: to review)?)?/g, () => {});
  grab(/,? ?(?:and )?(?:mark it |treat it )?(?:as (?:an? )?(account takeover|mule activity|social engineering scam|card testing|dormant reactivation)|with no fraud reason)/g,
    m => { then.reason = m[1] ? REASONS.find(r => r[0] === m[1])[1] : 'NONE'; });
  grab(/,? ?(?:and )?(?:also )?freeze the account/g, () => { then.freeze = true; });
  grab(/[.,;]? ?(?:once (?:that|this|it) matches,? |after that,? |if (?:that|this|it) matches,? )?(?:and )?(?:then )?(?:don't|do not) check any (?:further|more|other) rules/g, () => { stop = true; });
  grab(/[.,;]? ?(?:and )?(?:then )?keep checking the rest(?: of the rules)?/g, () => { if (stop !== null) unsure('stop and continue'); stop = false; });
  if (!then.reason || stop === null) unsure('incomplete outcome');
  if (then.decision !== 'DECLINE') then.freeze = false;
  cut.sort((a, b) => b[0] - a[0]);
  let rest = s;
  for (const [i, n] of cut) rest = rest.slice(0, i) + ' | ' + rest.slice(i + n);
  return { then, stop, rest };
}

// leftover after removing the outcome: one condition, possibly introduced by if/when and closed by then
function conditionText(rest) {
  const parts = rest.split('|').map(p => p.replace(/^[\s.,;:]+|[\s.,;:]+$/g, '').replace(/^(?:and |then )+/, '').replace(/(?: then| and)+$/, '').trim()).filter(Boolean);
  if (parts.length !== 1) unsure('condition is split around the outcome');
  let c = parts[0];
  c = c.replace(/^(?:if|when|whenever|in case)\s+/, '').replace(/,?\s*then$/, '').trim();
  if (/^(?:if|when) /.test(c)) unsure('double if');
  if (/[.;]/.test(c.replace(/\b\d+\.\d+\b/g, ''))) unsure('several sentences in the condition');
  return c;
}

// ---------- 3. grouping ----------
function splitTop(s, sep) {   // split on sep outside "both..and" / "either..or" is NOT tracked: callers validate by parsing
  return s.split(sep);
}
function parseCond(s, q, depth = 0) {
  if (depth > 8) unsure('too deep');
  s = s.trim().replace(/^(?:that |and |or )/, '').replace(/[\s,]+$/, '');
  let m;
  if (/^all of an empty list of conditions\b/.test(s)) return { all: [] };
  if (/^(?:any|at least one|one) of an empty list of conditions\b/.test(s)) return { any: [] };
  if ((m = /^it is not the case that (.+)$/.exec(s))) return { not: parseCond(m[1], q, depth + 1) };
  if ((m = /^(?:all of these|all of the following|(two|three|four|five|six) things)(?: (?:hold|holds|are true|come together|are met|apply|happen))?(?: together)?\s*:\s*(.+)$/.exec(s)))
    return { all: parseList(m[2], q, depth, m[1] ? NUM_WORDS[m[1]] : null) };
  if ((m = /^(?:any one of these|any of these|at least one of these|any one of the following|one of these things)(?: (?:holds?|is true|happens|applies))?\s*:\s*(.+)$/.exec(s)))
    return { any: parseList(m[1], q, depth, null) };
  if ((m = /^both (.+)$/.exec(s))) return { all: binary(m[1], ' and ', q, depth) };
  if ((m = /^either (.+)$/.exec(s))) return { any: binary(m[1], ' or ', q, depth) };
  // top-level list "A, B, and on top of both of those C" / "A, and B" / "A and B"
  const items = commaItems(s);
  if (items.length > 1) return { all: items.map(x => parseCond(x, q, depth + 1)) };
  const ands = tryBinaryAll(s, q, depth);
  if (ands) return ands;
  return leaf(s, q);
}
const CONNECT = /,?\s*(?:and )?(?:on top of (?:both|all|each) of (?:those|these|that)|in addition|also|as well),?\s*/g;
function commaItems(s) {
  s = s.replace(CONNECT, ', ');
  let items = s.split(/,\s*(?:and\s+)?/).map(x => x.trim()).filter(Boolean);
  // re-join value lists that the comma split cut ("is one of q0q, q1q and q2q")
  const out = [];
  for (const it of items) {
    const prev = out[out.length - 1];
    if (prev && /\b(?:one of|none of|contains any of these|ignoring case)\b/.test(prev) && /^(?:(?:and|or) )?(?:q\d+q|[a-z0-9+\-]+(?: [a-z]+)?)$/.test(it)) out[out.length - 1] = prev + ', ' + it;
    else if (prev && /\bcontains any of these$/.test(prev) && /^ignoring case/.test(it)) out[out.length - 1] = prev + ', ' + it;
    else out.push(it);
  }
  return out;
}
function parseList(s, q, depth, n) {
  const items = commaItems(s).map(x => parseCond(x, q, depth + 1));
  if (n && items.length !== n) unsure(`said ${n} things, found ${items.length}`);
  if (items.length < 1) unsure('empty list');
  return items;
}
// "A and B" (both) / "A or B" (either): exactly one split point must give two parsable halves
function binary(s, sep, q, depth) {
  const idx = []; let i = -1;
  while ((i = s.indexOf(sep, i + 1)) >= 0) idx.push(i);
  const ok = [];
  for (const k of idx) {
    try { ok.push([parseCond(s.slice(0, k), q, depth + 1), parseCond(s.slice(k + sep.length), q, depth + 1)]); } catch (e) { if (!(e instanceof Unsure)) throw e; }
  }
  if (ok.length !== 1) unsure(`ambiguous "${sep.trim()}" split (${ok.length} readings)`);
  return ok[0];
}
function tryBinaryAll(s, q, depth) {
  // a bare 'A and B or C' is never said; 'or' inside comparisons ('60 or more', 'missing or null') is fine
  const bare = s.replace(/ or (?:more|less|fewer|older|greater|higher|above|lower|later|earlier|null)\b/g, ' ').replace(/q\d+q(?:, | or )/g, '');
  if (!/ and /.test(s) || / or /.test(bare)) return null;
  let asLeaf = null, asPair = null;
  try { asLeaf = leaf(s, q); } catch (e) { if (!(e instanceof Unsure)) throw e; }
  try { asPair = binary(s, ' and ', q, depth); } catch (e) { if (!(e instanceof Unsure)) throw e; }
  if (asLeaf && asPair) unsure('"and" could join two conditions or be inside one');
  return asPair ? { all: asPair } : null;
}

// ---------- 4. leaves ----------
function listValues(str, q, fact) {
  const toks = str.split(/\s*(?:,|\band\b|\bor\b)\s*/).map(x => x.trim()).filter(Boolean);
  if (!toks.length) unsure('empty value list');
  return toks.map(t => {
    const m = /^q(\d+)q$/.exec(t);
    if (m) return q[+m[1]];
    const v = enumWord(fact, t);
    if (v == null) unsure('list element ' + t);
    return v;
  });
}
function enumWord(fact, w) {
  w = w.replace(/^(?:the |an? )/, '').replace(/ (?:customers?|segment|rail|mode)$/, '').trim();
  if (fact === 'event.customer.age_band') { const m = /^(?:aged )?(\d+)(?:\+| or more| and over| or older)$/.exec(w); if (m) return m[1] + '+'; const r = /^(?:aged )?(\d+)\s*(?:-|to)\s*(\d+)$/.exec(w); if (r) return `${r[1]}-${r[2]}`; return null; }
  const t = ENUM_WORDS[fact]; return t && t[w] !== undefined ? t[w] : null;
}

// value token after an operator phrase
function scalar(str, q, fact) {
  str = str.trim().replace(/[.,]$/, '');
  let m;
  if ((m = /^(?:the )?number (-?\d+)(?: taka| minutes| days| times| percent)?$/.exec(str))) return +m[1];
  if ((m = /^(?:the )?(?:string|text) q(\d+)q$/.exec(str))) return q[+m[1]];
  if ((m = /^q(\d+)q$/.exec(str))) return q[+m[1]];
  if ((m = /^(-?\d+)(?: taka| minutes| days| times| percent)?$/.exec(str))) return +m[1];
  if (str === 'true' || str === 'false') return str === 'true';
  const e = enumWord(fact, str); if (e != null) return e;
  unsure('value ' + str);
}

function leaf(s, q) {
  s = s.trim().replace(/^(?:that |and |or )/, '');
  let m;
  // whole-leaf idioms
  if ((m = /^(?:(?:it|the transfer|the payment|this transfer|this payment)(?:'s| is| was)? )?(?:sent|made|paid) (?:by|over|via|through|on) (npsb|beftn|rtgs|internal)(?: rail)?$/.exec(s)) ||
      (m = /^(?:it(?:'s| is)|this is|the event is) an? (npsb|beftn|rtgs|internal) transfer$/.exec(s)))
    return { fact: 'event.rail', op: 'eq', value: ENUM_WORDS['event.rail'][m[1]] };
  if (/^(?:it(?:'s| is) (?:a |an )?)?(?:(?:transfer|payment) )?to a payee (?:they|the customer|this customer) (?:have|has) never paid(?: before)?$/.test(s) ||
      /^(?:it(?:'s| is) )?a transfer to a payee (?:they|the customer|this customer) (?:have|has) never paid(?: before)?$/.test(s) ||
      /^the payee (?:has )?never been paid(?: before)?(?: by (?:this|the) customer)?$/.test(s) ||
      /^(?:the customer|they|this customer) (?:have|has) never paid (?:this|the) payee(?: before)?$/.test(s))
    return { fact: 'counterparty.is_new', op: 'eq', value: true };
  if ((m = /^(?:it|this|the event)(?:'s| is| was) (?:a|an) ([a-z\- ]+?)(?: event)?$/.exec(s)) && EVENT_TYPE_WORDS[m[1]])
    return { fact: 'event.type', op: 'eq', value: EVENT_TYPE_WORDS[m[1]] };
  if (/^the payee (?:has been|was|is) (?:confirmed|marked) (?:as )?(?:a )?fraud(?:ster)?(?: by the (?:bank's )?analysts)?$/.test(s) ||
      /^the (?:bank's )?analysts (?:have )?confirmed (?:the|this) payee (?:as )?(?:a )?fraud(?:ster)?$/.test(s))
    return { fact: 'counterparty.confirmed_fraud', op: 'eq', value: true };
  if ((m = /^(?:it|the payment|the card payment|this payment)(?:'s| is| was)? (?:made |used )?(online|at a point of sale|at a point-of-sale|in person at a point of sale)$/.exec(s)))
    return { fact: 'event.entry_mode', op: 'eq', value: m[1] === 'online' ? 'ONLINE' : 'POS' };
  if ((m = /^the customer is (?:an? )?(student|salaried|business|elderly|expat family|general)(?: customer)?$/.exec(s)))
    return { fact: 'event.customer.segment', op: 'eq', value: ENUM_WORDS['event.customer.segment'][m[1]] };
  if ((m = /^the customer is aged (\d+) or (?:more|older)$/.exec(s)) && AGE_BANDS.includes(m[1] + '+'))
    return { fact: 'event.customer.age_band', op: 'eq', value: m[1] + '+' };
  if ((m = /^the customer is aged (\d+)\s*(?:-|to)\s*(\d+)$/.exec(s)) && AGE_BANDS.includes(`${m[1]}-${m[2]}`))
    return { fact: 'event.customer.age_band', op: 'eq', value: `${m[1]}-${m[2]}` };

  // operator + value, then the subject left over names the fact
  let op, value, subject, listStr;
  if ((m = /^(.+?) (?:is|are|was) missing or null$/.exec(s))) { op = 'is_missing'; value = null; subject = m[1]; }
  else if ((m = /^(.+?) contains? any of these,? ignoring case:? (.+)$/.exec(s))) { op = 'contains_any'; listStr = m[2]; subject = m[1]; }
  else if ((m = /^(.+?) (?:is|are|was) one of an empty list of values\b.*$/.exec(s))) { op = 'in'; value = []; subject = m[1]; }
  else if ((m = /^(.+?) (?:is|are|was) none of an empty list of values\b.*$/.exec(s))) { op = 'not_in'; value = []; subject = m[1]; }
  else if ((m = /^(.+?) (?:is|are|was) none of(?: these(?: [a-z ]+?)?)?:? (.+)$/.exec(s))) { op = 'not_in'; listStr = m[2]; subject = m[1]; }
  else if ((m = /^(.+?) (?:is|are|was) one of(?: these(?: [a-z ]+?)?)?:? (.+)$/.exec(s))) { op = 'in'; listStr = m[2]; subject = m[1]; }
  else if ((m = /^(.+?) (?:is not equal to|is something other than|does not equal) (.+)$/.exec(s))) { op = 'neq'; subject = m[1]; value = m[2]; }
  else {
    const num = numericOp(s);
    if (num) ({ op, value, subject } = num);
    else if ((m = /^(.+?) ((?:was |is )?(?:done |made )?(?:by|via|through|using)|equals|is equal to|is set to|is|was|were) ((?:the )?(?:number -?\d+|string q\d+q|text q\d+q)|q\d+q|true|false|-?\d+(?: taka| minutes| days)?)$/.exec(s))) { op = 'eq'; subject = m[1] + (/by|via|through|using/.test(m[2]) ? ' ⟨by⟩' : ''); value = m[3]; }
    else unsure('no operator in "' + s + '"');
  }
  if (/\b(?:is|are|was) missing or null\b|\bor (?:more|less|fewer|greater|higher|above)\b|\bat least\b|\b(?:more|less|fewer) than\b|\bequals\b|\bis equal to\b|\b(?:one|none) of\b|\bcontains any\b|\bit is not the case\b|\b(?:either|both)\b|\b(?:and|or) (?:the|this|it|its|their|they|it's)\b[^⟨]*\b(?:is|was|are|were|has|have|had|made|sent|used)\b/.test(subject.replace(/⟨[^⟩]*⟩/g, '')))
    unsure('two comparisons in one leaf');
  // a leaf joins nothing: a bare "and"/"or" left in its subject means two conditions (or an unknown idiom) -> decline
  const joined = subject.replace(/⟨[^⟩]*⟩/g, ' ')
    .replace(/\b(?:transfers?|logins?|mfs cash-?outs?|card payments?|bill payments?) (?:or|and) (?:transfers?|logins?|mfs cash-?outs?|card payments?|bill payments?)\b/g, ' ')
    .replace(/\bmissing or null\b|\boutkinds\b/g, ' ');
  if (/\b(?:and|or)\b/.test(joined)) unsure('a bare and/or inside one leaf');
  // "never paid" is a comparison of its own, except as the filter of a sum ("total of transfers to payees never paid")
  if (/\bnever (?:been )?paid\b/.test(subject) && !/\b(?:total|sum)\b/.test(subject)) unsure('never-paid inside another comparison');
  const fact = factOf(subject, s, op, value, listStr);
  if (listStr !== undefined) value = listValues(listStr, q, fact);
  else if (typeof value === 'string') value = scalar(value, q, fact);
  if (op === 'is_missing') value = null;
  return { fact, op, value };
}

// "N or more", "at least N", "more than N", ... ; the window number "in the W minutes before" is not the value
function numericOp(s) {
  const t = s.replace(/\b(?:in|during|within) the (?:last |past )?(\d+) minutes? (?:before|prior to)(?: this(?: one| event| payment| transaction| transfer)?| it)?/, ' ⟨w$1⟩ ')
             .replace(/\b(?:of|for|worth) (?:100 taka or less|at most 100 taka|no more than 100 taka)/, ' ⟨small⟩ ')
             .replace(/\b(?:of|for|worth) (?:at least 10000 taka|10000 taka or more)/, ' ⟨big⟩ ');
  const pats = [
    [/\b(?:at least|no less than|no fewer than) (-?\d+)\b/, 'gte'], [/\bno more than (-?\d+)\b/, 'lte'],
    [/\b(?:more|greater|higher|larger|bigger) than (-?\d+)\b/, 'gt'], [/\b(?:less|fewer|lower|smaller) than (-?\d+)\b/, 'lt'],
    [/\b(-?\d+)(?: taka| minutes?(?: ago)?| days?(?: ago)?| times| percent| different [a-z\- ]+?| [a-z\- ]+?)? or (?:more|greater|higher|above|later)\b/, 'gte'],
    [/\b(-?\d+)(?: taka| minutes?(?: ago)?| days?(?: ago)?| times| percent| different [a-z\- ]+?| [a-z\- ]+?)? or (?:less|fewer|lower|earlier)\b/, 'lte'],
    [/\b(?:equals?|is equal to|is exactly|exactly) (?:the number )?(-?\d+)\b/, 'eq'],
  ];
  const hits = [];
  for (const [re, op] of pats) { const m = re.exec(t); if (m) hits.push({ op, value: +m[1], at: m.index, len: m[0].length, text: m[0] }); }
  // overlapping matches of the same number (e.g. "at least 2 ... or more") are contradictory
  const nums = (t.replace(/⟨w\d+⟩/g, '').match(/-?\b\d+\b/g) || []).filter(x => !/^q\d+q$/.test(x));
  if (!hits.length) return null;
  const ops = new Set(hits.map(h => h.op));
  if (ops.size > 1 || nums.length !== 1) unsure('several numbers / comparisons in one leaf');
  const h = hits.sort((a, b) => b.len - a.len)[0];
  const unit = /days? ago/.test(h.text) ? ' ⟨days⟩' : /minutes? ago/.test(h.text) ? ' ⟨ago⟩' : /minutes?/.test(h.text) ? ' ⟨minutes⟩' : /\btimes\b/.test(h.text) ? ' ⟨times⟩' : /\bdifferent\b/.test(h.text) ? ' different ' + h.text.replace(/^.*different /, '').replace(/ or (?:more|less|fewer).*$/, '') : /\d+ (?!taka|percent|days?)([a-z\- ]+?) or (?:more|less|fewer)/.test(h.text) ? ' ' + /\d+ ([a-z\- ]+?) or (?:more|less|fewer)/.exec(h.text)[1] : '';
  const subject = (t.slice(0, h.at) + ' ⟨v⟩' + unit + ' ' + t.slice(h.at + h.len)).replace(/\s+/g, ' ').trim();
  return { op: h.op, value: String(h.value), subject };
}

// ---------- fact recognition ----------
function typesOf(s) {
  const has = re => re.test(s);
  if (has(/\boutkinds\b/)) { if (!has(/outgoing/)) unsure('four kinds without "outgoing"'); return OUT; }
  if (has(/outgoing payments?/)) unsure('outgoing payments said without their four kinds');
  const tr = has(/\btransfers?\b/), mfs = has(/\b(?:mfs )?cash-?outs?\b/), card = has(/\bcard (?:payments?|transactions?)\b|\b(?:this|the same|that) card\b|\bcard was used\b/),
        bill = has(/\bbill payments?\b|\bbills\b/), login = has(/\blog(?:ged)? ?in\b|\blogins?\b/), sim = has(/\bsim\b/),
        dev = has(/\bdevice change|changed (?:their |the |a )?device|moved (?:the account|their account|it) (?:from|to)|switched devices?/),
        pwd = has(/\bpassword\b/);
  const t = [];
  if (tr) t.push('TRANSFER'); if (mfs) t.push('MFS_CASHOUT'); if (card) t.push('CARD_TXN'); if (bill) t.push('BILL_PAY');
  if (login) t.push('LOGIN'); if (sim) t.push('SIM_SWAP'); if (dev) t.push('DEVICE_CHANGE'); if (pwd) t.push('PASSWORD_RESET');
  return t;
}
const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));

function featureOf(sub, op, w) {
  const has = re => re.test(sub);
  let types = typesOf(sub);
  // a "device" leaf about other events on the same device is keyed by device, it is not a device change
  let agg;
  if (has(/\bdifferent\b|\bdistinct\b/)) agg = 'distinct';
  else if (has(/\btotal\b|\bsum\b|\badd(?:ed|s)? up\b|\bcombined\b|\baltogether\b/)) agg = 'sum';
  else if (has(/\blargest\b|\bbiggest\b|\bhighest\b|\bmaximum\b|\blargest single\b/)) agg = 'max';
  else if (has(/⟨ago⟩|\bminutes? (?:ago|since|have passed|had passed|passed)\b|⟨minutes⟩.*\b(?:since|ago)\b|\b(?:since|ago)\b.*⟨minutes⟩/) && w == null) agg = 'minsSince';
  else if (has(/\bmemo\b|\bmethod\b|\bnew device\b|⟨by⟩/) && (op === 'eq' || op === 'neq' || op === 'in' || op === 'not_in' || op === 'contains_any' || op === 'is_missing')) agg = 'latestField';
  else agg = 'count';
  let filter = null;
  if (has(/\bfail(?:ed|s|ing|ure)?\b|\bunsuccessful\b|\bwrong password\b/)) filter = 'failed';
  else if (has(/\bsuccessful(?:ly)?\b|\bsucceeded\b/)) filter = 'success';
  else if (has(/⟨small⟩/)) filter = 'small';
  else if (has(/⟨big⟩/)) filter = 'big';
  else if (has(/never (?:been )?paid|new payees?|first-time payees?/)) filter = 'newpayee';
  let key = null;
  if (has(/\b(?:same|this|that) device\b|\bthe device\b/)) key = 'device_id';
  else if (has(/\b(?:same|this|that) card\b/)) key = 'card_id';
  else if (has(/\b(?:same|this|that) payee\b|\bthe payee(?:'s)? account\b|\bpayee account\b/)) key = 'counterparty.account_id';
  if (key === 'device_id' && types.includes('DEVICE_CHANGE') && !has(/device change/)) types = types.filter(t => t !== 'DEVICE_CHANGE');
  let cur = null;
  if (has(/\b(?:counting|including|includes|plus) (?:this|the current)\b|\b(?:this|the current) (?:one|transfer|payment|event|cash-?out) (?:included|counts|counting)\b/)) cur = true;
  if (has(/\bnot (?:counting|including) (?:this|the current)\b|\bexcluding (?:this|the current)\b|\bbefore this one, not counting\b/)) cur = false;
  if (agg === 'minsSince' || agg === 'latestField') w = null;
  let field = null;
  if (agg === 'latestField') field = has(/\bmemo\b/) ? 'memo' : has(/\bnew device\b/) ? 'new_device_id' : has(/\bmethod\b|⟨by⟩/) ? 'method' : null;
  if (agg === 'distinct') field = has(/\bagents?\b/) ? 'agent_id' : has(/\bdevices?\b/) && !key ? 'device_id' : has(/\bcustomers?\b|\bpeople\b|\bpersons?\b|\busers?\b/) ? 'customer.id' : has(/\baccounts?\b|\bsenders?\b|\bpayers?\b/) ? 'account_id' : null;
  if (field === 'device_id' && key === 'device_id') key = null;

  const cand = Object.entries(FEATURES).filter(([name, sp]) =>
    sameSet(sp.types, types) && sp.agg === agg && (sp.win == null ? w == null : sp.win === w) &&
    (FILTER_CAT[name] || null) === filter && (field == null || sp.field === field) &&
    (key == null || sp.key === key) && (cur == null || sp.cur === cur));
  // "the customer" / "this account" only break ties (a customer owns exactly one account)
  if (cand.length > 1 && !key) {
    const k = has(/\b(?:the|this|same) customer\b|\bthey\b|\btheir\b/) ? 'customer.id' : has(/\b(?:the|this|same) account\b/) ? 'account_id' : null;
    const narrowed = k ? cand.filter(([, sp]) => sp.key === k) : cand;
    if (narrowed.length === 1) return narrowed[0][0];
  }
  if (cand.length !== 1) unsure(`feature: ${cand.length} candidates for types=${types} agg=${agg} w=${w} filter=${filter} key=${key} cur=${cur}`);
  // the current-event flag must not contradict what was said when two features differ only by it
  return cand[0][0];
}

function factOf(subject, whole, op, value, listStr) {
  const wm = /⟨w(\d+)⟩/.exec(subject) || /\b(?:in|during|within) the (?:last |past )?(\d+) minutes? (?:before|prior to)/.exec(whole);
  const w = wm ? +wm[1] : null;
  const sub = subject.replace(/⟨w\d+⟩/g, ' ').replace(/⟨v⟩/g, ' ').replace(/\s+/g, ' ').trim();
  const has = re => re.test(sub);
  const strVal = listStr !== undefined || (typeof value === 'string' && /q\d+q/.test(value));
  // ----- built-ins and event fields (exactly one family must fire) -----
  const hits = [];
  const add = (cond, f) => { if (cond) hits.push(f); };
  const featureish = w != null || typesOf(sub).length > 0 && /\b(?:times|number of|different|total|sum|largest|biggest|highest|minutes? ago|minutes? since|latest|last|previous|most recent|earlier|already)\b/.test(sub);
  add(/percent|%/.test(sub) && /average monthly/.test(sub), 'txn.amount_pct_of_monthly_avg');
  add(!featureish && /\bamount\b/.test(sub) && !/percent|average monthly|total|sum|largest/.test(sub), 'event.amount');
  add(/\bbalance\b/.test(sub), 'account.balance');
  add(/\bhour\b/.test(sub), 'txn.hour');
  add(/\bhome\b/.test(sub) && typeof value === 'string' && /^(?:true|false)$/.test(value), 'txn.geo_is_home');
  add(/\bhome (?:city|district|geo|location|area)\b/.test(sub) && strVal, 'event.customer.home_geo');
  add(/\blast active\b|\bdays since (?:the customer|they) (?:was |were )?(?:last )?active\b/.test(sub), 'event.customer.last_active_days');
  add(/\baccount (?:was )?opened\b|\baccount age\b|\bdays since (?:the )?account\b/.test(sub), 'event.customer.account_age_days');
  add(/\baverage monthly\b/.test(sub) && !/percent|%/.test(sub), 'event.customer.avg_monthly_out');
  add(/\bsegment\b/.test(sub), 'event.customer.segment');
  add(/\bage band\b|\bage group\b/.test(sub), 'event.customer.age_band');
  add(/\bmemo\b/.test(sub) && !featureish && !/\b(?:latest|last|previous|most recent|earlier)\b/.test(sub), 'event.memo');
  add(/\brail\b/.test(sub), 'event.rail');
  add(/\bentry mode\b|\bhow the card was used\b/.test(sub), 'event.entry_mode');
  add(/\bmerchant(?:'s)? (?:category|kind)\b|\bwhat the merchant sells\b/.test(sub), 'event.merchant.category');
  add(/\bmerchant(?:'s)? country\b/.test(sub), 'event.merchant.country');
  add(/\bbiller(?:'s)? category\b|\bkind of bill\b|\bbill category\b/.test(sub), 'event.biller_category');
  add(/\bpayee(?:'s)? name\b/.test(sub), 'event.counterparty.name');
  add(/\bpayee(?:'s)? bank\b/.test(sub), 'event.counterparty.bank');
  add(/\bsource country\b|\bremittance came from\b|\bcountry the remittance\b/.test(sub), 'event.source_country');
  add(/\b(?:place|city|district|location) (?:where )?(?:it|the event|this|the payment|the transfer) was made\b|\bmade from\b/.test(sub) && strVal, 'event.geo');
  add(/\bconfirmed\b.*\bfraud/.test(sub), 'counterparty.confirmed_fraud');
  add(/\bpayee is new\b|\bnew payee\b/.test(sub) && !featureish, 'counterparty.is_new');
  add(/\bfirst paid\b/.test(sub) && /\bdays?\b|⟨days⟩/.test(sub), 'counterparty.first_seen_days');
  add(/\bbeneficiary\b/.test(sub) && /\bminutes?\b|⟨ago⟩|⟨minutes⟩/.test(sub), 'counterparty.mins_since_beneficiary_add');
  const nonFeat = [...new Set(hits)];
  if (nonFeat.length > 1) unsure('several facts fit: ' + nonFeat.join(','));
  if (nonFeat.length === 1) {
    if (w != null && nonFeat[0] !== 'counterparty.mins_since_beneficiary_add') unsure('a window on a non-feature fact');
    return nonFeat[0];
  }
  if (/\brisk\b|\bscore\b|\bvelocity\b/.test(sub)) unsure('not in the table');
  return featureOf(sub, op, w);
}

// ---------- entry ----------
// returns { when, then, stop } or null (with .reason on the function for debugging)
function fastParse(text) {
  try {
    const { s, quotes } = normalise(text);
    const { then, stop, rest } = takeOutcome(s);
    const when = parseCond(conditionText(rest), quotes);
    return { when, then, stop };
  } catch (e) {
    if (e instanceof Unsure) { fastParse.lastReason = e.message; return null; }
    throw e;
  }
}
module.exports = { fastParse };
