'use strict';
// One simulated night: ordering, idempotency, ledger and the decision pipeline (Problem Statement 6, 10).
// Every event of a night is processed strictly in seq order by one queue, so concurrent requests for the same
// account can never race: a rush of 30 withdrawals is decided one after another against the real balance.
const { prepare, evaluate } = require('../rule-engine/src/engine');
const { compileRuleset } = require('../rule-engine/src/compiler');
const { MONEY_IN, MONEY_OUT } = require('./validate');

const ACK = () => ({ status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } });
const err = (status, code) => ({ status, body: { error: code } });

// Payload identity for duplicates: same event, same payload. received_at is the network's, not the event's.
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => k !== 'received_at').sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

class Night {
  constructor(id, llm, log = () => {}) {
    this.id = id; this.llm = llm; this.log = log;
    this.next = 1;                 // the seq the night is waiting for
    this.done = new Map();         // seq -> { key, res }   answered (incl. 422)
    this.pending = new Map();      // seq -> { key, ev, arrived, promise, resolve }
    this.givenUp = new Set();      // seqs skipped after the gap timeout
    this.history = [];             // valid, processed events in seq order (features read this)
    this.bySeq = new Map();
    this.accounts = new Map();     // account_id -> { balance }  (available balance)
    this.frozen = new Set();
    this.holds = new Map();        // seq -> { open, account, amount, creditTo }
    this.holdsPerHour = new Map(); // 'YYYY-MM-DDTHH' (Dhaka) -> final HOLDs used
    this.confirmedFraud = new Set();
    this.ruleset = null;           // prepared ruleset
    this.cap = 0; this.gapMs = 1500;
    this.timer = null; this.busy = false; this.started = false; this.ended = false;
  }

  // ---- delivery: ordering + idempotency ----
  submit(ev, arrived = Date.now()) {
    const key = canonical(ev), seq = ev.seq;
    // a 400 changes no state and does not take its seq's turn: check accounts before queueing
    if ((MONEY_IN.has(ev.type) || MONEY_OUT.has(ev.type)) && this.started) { const bad = this.unknownAccount(ev); if (bad) return Promise.resolve(bad); }
    const d = this.done.get(seq);
    if (d) return Promise.resolve(d.key === key ? d.res : err(409, 'PAYLOAD_MISMATCH'));
    const p = this.pending.get(seq);
    if (p) return p.key === key ? p.promise : Promise.resolve(err(409, 'PAYLOAD_MISMATCH'));
    if (seq < this.next || this.givenUp.has(seq)) return Promise.resolve(err(409, 'STALE_SEQ'));
    let resolve; const promise = new Promise(r => { resolve = r; });
    this.pending.set(seq, { key, ev, arrived, promise, resolve });
    this.pump();
    return promise;
  }

  async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      let progressed = false;
      while (this.pending.has(this.next)) {
        const p = this.pending.get(this.next);
        let res;
        try { res = await this.process(p.ev, p.arrived); }
        catch (e) { this.log('process error', e); res = err(500, 'INTERNAL'); }
        this.pending.delete(p.ev.seq);
        if (res.status !== 500) {
          this.done.set(p.ev.seq, { key: p.key, res });
          this.history.push(p.ev); this.bySeq.set(p.ev.seq, p.ev);
        }
        p.resolve(res);
        this.next++;
        progressed = true;
      }
      if (progressed && this.timer) { clearTimeout(this.timer); this.timer = null; }
      // stalled: something later is waiting for a seq that has not arrived -> give it up after the gap timeout
      if (this.pending.size && !this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          if (this.pending.has(this.next) || !this.pending.size) return this.pump();
          const first = Math.min(...this.pending.keys());
          for (let s = this.next; s < first; s++) this.givenUp.add(s);
          this.log(`night ${this.id}: gave up seq ${this.next}..${first - 1}`);
          this.next = first;
          this.pump();
        }, this.gapMs);
      }
    } finally { this.busy = false; }
    if (this.pending.has(this.next)) this.pump();     // arrivals during the last await
  }

  // ---- one event, in order ----
  async process(ev, arrived) {
    switch (ev.type) {
      case 'SESSION_START': return this.start(ev, arrived);
      case 'RULES_UPDATE': return this.rulesUpdate(ev, arrived);
      case 'ANALYST_VERDICT': this.verdict(ev); return ACK();
      case 'SESSION_END': this.ended = true; return ACK();
    }
    if (MONEY_IN.has(ev.type) || MONEY_OUT.has(ev.type)) {
      return MONEY_IN.has(ev.type) ? this.moneyIn(ev) : this.moneyOut(ev);
    }
    return ACK();
  }

  unknownAccount(ev) {
    if (!this.accounts.has(ev.account_id)) return err(400, 'UNKNOWN_ACCOUNT');
    if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !this.accounts.has(ev.counterparty.account_id)) return err(400, 'UNKNOWN_ACCOUNT');
    return null;
  }

  async compile(rules, arrived) {
    // compiling counts toward this request's 8 s; leave room for the queue wait already spent
    const budgetMs = Math.max(1000, Math.min(7000, arrived + 7300 - Date.now()));
    const partial = process.env.NW_PARTIAL !== 'off';
    const compiled = await compileRuleset(rules, this.llm, { budgetMs, partial });
    if (compiled.skipped && compiled.skipped.length) this.log(`night ${this.id}: left out uncompilable rules: ${compiled.skipped.join(' | ')}`);
    return prepare(compiled);
  }

  async start(ev, arrived) {
    const c = ev.config;
    this.cap = c.hold_capacity_per_hour; this.gapMs = c.gap_timeout_ms;
    for (const a of c.accounts) this.accounts.set(a.account_id, { balance: a.balance });
    this.started = true;
    try { this.ruleset = await this.compile(c.rules, arrived); return ACK(); }
    catch (e) {
      // the night exists with its config and accounts but no rules: every event gets the default (Rule Language 1.8)
      this.ruleset = prepare({ default: c.rules.default, rules: [] });
      this.log(`night ${this.id}: SESSION_START compile failed: ${e.message}`);
      return err(422, 'COMPILATION_FAILED');
    }
  }

  async rulesUpdate(ev, arrived) {
    try { this.ruleset = await this.compile(ev.rules, arrived); return ACK(); }
    catch (e) { this.log(`night ${this.id}: RULES_UPDATE seq ${ev.seq} compile failed: ${e.message}`); return err(422, 'COMPILATION_FAILED'); }  // previous ruleset stays
  }

  // ---- money ----
  moneyIn(ev) {
    const a = this.accounts.get(ev.account_id);
    a.balance += ev.amount;                                          // credited even into a frozen account
    return { status: 200, body: { decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [], balance_after: a.balance, facts: {},
      explanation: `APPROVE: ${ev.type} credits ${ev.amount} Taka (money coming in is always credited; no rules are evaluated).` } };
  }

  moneyOut(ev) {
    const a = this.accounts.get(ev.account_id);
    const out = (decision, reasons, explanation) => ({ status: 200, body: { decision, reason_codes: reasons, matched_rules: [], actions: [], balance_after: a.balance, facts: {}, explanation } });
    if (this.frozen.has(ev.account_id)) return out('DECLINE', ['ACCOUNT_FROZEN'], `DECLINE: account ${ev.account_id} is frozen.`);
    if (a.balance < ev.amount) return out('DECLINE', ['INSUFFICIENT_FUNDS'], `DECLINE: available balance ${a.balance} Taka is lower than the amount ${ev.amount} Taka.`);

    const r = evaluate(this.ruleset, { event: ev, history: this.history, balance: a.balance, confirmedFraud: this.confirmedFraud });
    let decision = r.decision, reasons = r.reason_codes, explanation = r.explanation;
    if (decision === 'HOLD') {
      const hour = ev.ts.slice(0, 13);                               // Dhaka clock hour in which the event happened
      const used = this.holdsPerHour.get(hour) || 0;
      if (used >= this.cap) {
        decision = 'APPROVE'; reasons = ['HOLD_CAPACITY_EXCEEDED'];
        explanation += ` Analyst capacity for ${hour}:00 is used up (${used}/${this.cap} holds), so it is approved instead.`;
      } else this.holdsPerHour.set(hour, used + 1);
    }
    const actions = [];
    if (decision === 'DECLINE' && r.freeze) { actions.push({ type: 'FREEZE', account_id: ev.account_id }); this.frozen.add(ev.account_id); }

    const internalTo = ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty.account_id : null;
    if (decision === 'APPROVE') {
      a.balance -= ev.amount;
      if (internalTo) this.accounts.get(internalTo).balance += ev.amount;   // credited immediately
    } else if (decision === 'HOLD') {
      a.balance -= ev.amount;                                        // reserved until an analyst decides
      this.holds.set(ev.seq, { open: true, account: ev.account_id, amount: ev.amount, creditTo: internalTo });
    }
    return { status: 200, body: { decision, reason_codes: reasons, matched_rules: r.matched_rules, actions, balance_after: a.balance, facts: r.facts, explanation } };
  }

  verdict(ev) {
    const h = this.holds.get(ev.ref_seq);
    if (h && h.open) {                                               // only an open HOLD has a money effect
      h.open = false;
      if (ev.verdict === 'FRAUD') this.accounts.get(h.account).balance += h.amount;          // released
      else if (h.creditTo) this.accounts.get(h.creditTo).balance += h.amount;               // captured (+ internal credit)
    }
    const ref = this.bySeq.get(ev.ref_seq);
    if (ev.verdict === 'FRAUD' && ref && ref.type === 'TRANSFER') this.confirmedFraud.add(ref.counterparty.account_id);
  }
}

module.exports = { Night, canonical };
