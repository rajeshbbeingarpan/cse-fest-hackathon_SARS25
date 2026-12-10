'use strict';
// Golden rule texts (Rule Language 1.7 conventions) with their exact compiled meaning. Shared by test/llm.js and test/fastparse.js.
const L = (fact, op, value) => ({ fact, op, value });
const D = (decision, reason, freeze, stop) => ({ then: { decision, reason, freeze }, stop });
const CASES = [
  ["If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
    { all: [L('f.mins_since_sim_swap', 'lte', 60), L('counterparty.is_new', 'eq', true), { any: [L('event.amount', 'gte', 50000), L('f.out_count_10m', 'gte', 1)] }] }, D('DECLINE', 'ACCOUNT_TAKEOVER', true, true)],
  ["Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.",
    { all: [L('f.mins_since_sim_swap', 'lte', 60), L('counterparty.is_new', 'eq', true), { any: [L('event.amount', 'gte', 50000), L('f.out_count_10m', 'gte', 1)] }] }, D('DECLINE', 'ACCOUNT_TAKEOVER', true, true)],
  ["If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.",
    { all: [L('f.failed_logins_45m', 'gte', 2), L('f.mins_since_sim_swap', 'lte', 60)] }, D('HOLD', 'ACCOUNT_TAKEOVER', false, false)],
  ["If the same card was used for 3 or more card payments in the 5 minutes before this one, and the same card made at least 2 card payments of 100 Taka or less in the 10 minutes before this one, decline it as card testing, freeze the account, and don't check any further rules.",
    { all: [L('f.card_cnt_5m', 'gte', 3), L('f.small_card_10m', 'gte', 2)] }, D('DECLINE', 'CARD_TESTING', true, true)],
  ["Hold it for the analysts as mule activity and keep checking the rest when 3 or more different sending accounts, counting this transfer, have sent transfers to the same payee account in the 15 minutes before this one.",
    L('f.senders_15m', 'gte', 3), D('HOLD', 'MULE_ACTIVITY', false, false)],
  ["If transfers from 4 or more different accounts, not counting this one, reached the same payee account in the 60 minutes before this one, decline it as mule activity and keep checking the rest.",
    L('f.payers_60m', 'gte', 4), D('DECLINE', 'MULE_ACTIVITY', false, false)],
  ["If the customer is an elderly customer, the payee has never been paid before, and the memo contains any of these, ignoring case: \"gift\", \"prize\", \"লটারি\", then hold it as a social engineering scam and keep checking the rest.",
    { all: [L('event.customer.segment', 'eq', 'ELDERLY'), L('counterparty.is_new', 'eq', true), L('event.memo', 'contains_any', ['gift', 'prize', 'লটারি'])] }, D('HOLD', 'SOCIAL_ENGINEERING_SCAM', false, false)],
  ["Decline it as a dormant reactivation and don't check any further rules when both the customer was last active 365 days or more before tonight and the amount is 300 or more percent of the customer's average monthly outgoing amount.",
    { all: [L('event.customer.last_active_days', 'gte', 365), L('txn.amount_pct_of_monthly_avg', 'gte', 300)] }, D('DECLINE', 'DORMANT_REACTIVATION', false, true)],
  ["Approve it with no fraud reason and keep checking the rest if it is not the case that either the transfer is sent by RTGS or the merchant's country is none of these: \"BD\".",
    { not: { any: [L('event.rail', 'eq', 'RTGS'), L('event.merchant.country', 'not_in', ['BD'])] } }, D('APPROVE', 'NONE', false, false)],
  ["If the memo is missing or null and the customer added this payee as a beneficiary 30 minutes ago or less, hold it as a social engineering scam and keep checking the rest.",
    { all: [L('event.memo', 'is_missing', null), L('counterparty.mins_since_beneficiary_add', 'lte', 30)] }, D('HOLD', 'SOCIAL_ENGINEERING_SCAM', false, false)],
  ["If the customer's risk score is more than 80, decline it as an account takeover and don't check any further rules.",
    L('unknown', 'gt', 80), D('DECLINE', 'ACCOUNT_TAKEOVER', false, true)],
  ["If the customer has failed to log in 3 or more times in the 15 minutes before this event, hold it for the analysts as an account takeover and keep checking the rest.",
    L('unknown', 'gte', 3), D('HOLD', 'ACCOUNT_TAKEOVER', false, false)],
  ["If whether the payee is new equals the number 1, decline it with no fraud reason and don't check any further rules.",
    L('counterparty.is_new', 'eq', 1), D('DECLINE', 'NONE', false, true)],
  ["Hold it with no fraud reason and keep checking the rest when the rail is one of an empty list of values, which is never true.",
    L('event.rail', 'in', []), D('HOLD', 'NONE', false, false)],
  ["If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from this account in the 30 minutes before this one, including this one, is more than 100000 Taka, hold it as mule activity and keep checking the rest.",
    L('f.out_sum_30m_inc', 'gt', 100000), D('HOLD', 'MULE_ACTIVITY', false, false)],
  ["If this account's MFS cash-outs in the 90 minutes before this one, counting this one, went through 3 or more different agents, decline it as mule activity, freeze the account, and keep checking the rest.",
    L('f.agents_90m', 'gte', 3), D('DECLINE', 'MULE_ACTIVITY', true, false)],
  ["Hold it for the analysts as an account takeover and keep checking the rest when all of these hold: the hour on a Dhaka clock is 1 or more, that hour is less than 5, and whether the place it was made is the customer's home equals false.",
    { all: [L('txn.hour', 'gte', 1), L('txn.hour', 'lt', 5), L('txn.geo_is_home', 'eq', false)] }, D('HOLD', 'ACCOUNT_TAKEOVER', false, false)],
  ["If the customer is aged 60 or more and the latest password reset of this customer was done by \"CALL_CENTER\", decline it as a social engineering scam and don't check any further rules.",
    { all: [L('event.customer.age_band', 'eq', '60+'), L('f.last_reset_method', 'eq', 'CALL_CENTER')] }, D('DECLINE', 'SOCIAL_ENGINEERING_SCAM', false, true)],
];

// order of children inside all/any does not change meaning; unknown.* names are free
function canon(c) {
  if (c.all || c.any) { const k = c.all ? 'all' : 'any'; return { [k]: c[k].map(canon).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1) }; }
  if (c.not) return { not: canon(c.not) };
  return { fact: String(c.fact).startsWith('unknown') ? 'unknown' : c.fact, op: c.op, value: c.op === 'is_missing' ? null : c.value };
}
module.exports = { CASES, canon };
