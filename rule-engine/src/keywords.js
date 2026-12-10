'use strict';
// Feature table. Every spec is data; features.js interprets it.
// spec: { types, key, win (minutes|null), cur (current event counts), filter, agg, field, desc }
const OUT = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const F = {};
const add = (name, spec) => { F[name] = spec; };

// ---- counts / sums / max / distinct over a window ----
add('f.agents_90m',   { types: ['MFS_CASHOUT'], key: 'account_id', win: 90, cur: true,  agg: 'distinct', field: 'agent_id',
  desc: 'number of different agent_id among MFS cash-outs of the same account in the last 90 min (current event counts)' });
add('f.bills_20m',    { types: ['BILL_PAY'], key: 'account_id', win: 20, cur: false, agg: 'count', desc: 'count of earlier bill payments of the same account in 20 min' });
add('f.card_30m',     { types: ['CARD_TXN'], key: 'card_id', win: 30, cur: false, agg: 'count', desc: 'count of earlier card payments of the same card in 30 min' });
add('f.card_cnt_5m',  { types: ['CARD_TXN'], key: 'card_id', win: 5,  cur: false, agg: 'count', desc: 'count of earlier card payments of the same card in 5 min' });
add('f.card_count_10m',{types: ['CARD_TXN'], key: 'card_id', win: 10, cur: false, agg: 'count', desc: 'count of earlier card payments of the same card in 10 min' });
add('f.card_txn_15m', { types: ['CARD_TXN'], key: 'card_id', win: 15, cur: false, agg: 'count', desc: 'count of earlier card payments of the same card in 15 min' });
add('f.card_max_120m',{ types: ['CARD_TXN'], key: 'card_id', win: 120, cur: true,  agg: 'max', field: 'amount', desc: 'largest amount among card payments of the same card in 120 min (current event counts); missing if none' });
add('f.card_max_30m', { types: ['CARD_TXN'], key: 'card_id', win: 30, cur: false, agg: 'max', field: 'amount', desc: 'largest amount among EARLIER card payments of the same card in 30 min; missing if none' });
add('f.cash_count_60m',{types: ['MFS_CASHOUT'], key: 'customer.id', win: 60, cur: false, agg: 'count', desc: 'count of earlier MFS cash-outs of the same CUSTOMER in 60 min' });
add('f.cash_max_45m', { types: ['MFS_CASHOUT'], key: 'account_id', win: 45, cur: false, agg: 'max', field: 'amount', desc: 'largest amount among earlier MFS cash-outs of the same account in 45 min; missing if none' });
add('f.cashouts_10m', { types: ['MFS_CASHOUT'], key: 'account_id', win: 10, cur: false, agg: 'count', desc: 'count of earlier MFS cash-outs of the same account in 10 min' });
add('f.cp_senders_30m',{types: ['TRANSFER'], key: 'counterparty.account_id', win: 30, cur: true, agg: 'distinct', field: 'account_id', desc: 'number of different sender account_id among transfers to the same payee in 30 min (current counts)' });
add('f.cust_amt_60m', { types: ['TRANSFER', 'LOGIN'], key: 'customer.id', win: 60, cur: false, agg: 'sum', field: 'amount', desc: 'sum of amount over earlier transfers or logins of the same customer in 60 min' });
add('f.dev_big_60m',  { types: ['TRANSFER', 'MFS_CASHOUT'], key: 'device_id', win: 60, cur: false, agg: 'count', filter: e => typeof e.amount === 'number' && e.amount >= 10000,
  desc: 'count of earlier transfers/MFS cash-outs of the same device with amount >= 10000 in 60 min' });
add('f.dev_fail_30m', { types: ['LOGIN'], key: 'device_id', win: 30, cur: false, agg: 'count', filter: e => e.success === false, desc: 'count of earlier FAILED logins on the same device in 30 min' });
add('f.dev_people_60m',{types: ['LOGIN', 'TRANSFER'], key: 'device_id', win: 60, cur: false, agg: 'distinct', field: 'customer.id', desc: 'number of different customers among earlier logins/transfers on the same device in 60 min (current does NOT count)' });
add('f.devices_60m',  { types: ['LOGIN'], key: 'customer.id', win: 60, cur: false, agg: 'distinct', field: 'device_id', desc: 'number of different devices among earlier logins of the same customer in 60 min' });
add('f.failed_25m',   { types: ['LOGIN'], key: 'customer.id', win: 25, cur: false, agg: 'count', filter: e => e.success === false, desc: 'count of earlier failed logins of the same customer in 25 min' });
for (const n of [20, 30, 45, 60])
  add(`f.failed_logins_${n}m`, { types: ['LOGIN'], key: 'customer.id', win: n, cur: false, agg: 'count', filter: e => e.success === false, desc: `count of earlier failed logins of the same customer in ${n} min` });
add('f.out_new_sum_90m',{types: ['TRANSFER'], key: 'account_id', win: 90, cur: false, agg: 'sum', field: 'amount', filter: e => e.counterparty == null || e.counterparty.first_seen == null,
  desc: 'sum of amount over earlier transfers of the same account to never-paid payees (first_seen null) in 90 min' });
add('f.out_cnt_60m',  { types: OUT, key: 'account_id', win: 60, cur: false, agg: 'count', desc: 'count of earlier outgoing payments of the same account in 60 min' });
for (const n of [10, 15, 20, 25, 30])
  add(`f.out_count_${n}m`, { types: OUT, key: 'account_id', win: n, cur: false, agg: 'count', desc: `count of earlier outgoing payments (transfer, MFS cash-out, card, bill) of the same account in ${n} min` });
add('f.out_sum_30m_inc',{types: OUT, key: 'account_id', win: 30, cur: true, agg: 'sum', field: 'amount', desc: 'sum of amount over outgoing payments of the same account in 30 min, INCLUDING the current event' });
for (const n of [15, 30, 60, 90])
  add(`f.out_sum_${n}m`, { types: OUT, key: 'account_id', win: n, cur: false, agg: 'sum', field: 'amount', desc: `sum of amount over earlier outgoing payments of the same account in ${n} min (current excluded)` });
add('f.payers_60m',   { types: ['TRANSFER'], key: 'counterparty.account_id', win: 60, cur: false, agg: 'distinct', field: 'account_id', desc: 'number of different sender accounts among EARLIER transfers to the same payee in 60 min (current excluded)' });
add('f.senders_15m',  { types: ['TRANSFER'], key: 'counterparty.account_id', win: 15, cur: true, agg: 'distinct', field: 'account_id', desc: 'number of different sender accounts among transfers to the same payee in 15 min (current counts)' });
add('f.senders_to_cp_60m',{types: ['TRANSFER'], key: 'counterparty.account_id', win: 60, cur: true, agg: 'distinct', field: 'account_id', desc: 'number of different sender accounts among transfers to the same payee in 60 min (current counts)' });
add('f.small_card_10m',{types: ['CARD_TXN'], key: 'card_id', win: 10, cur: false, agg: 'count', filter: e => typeof e.amount === 'number' && e.amount <= 100, desc: 'count of earlier card payments of the same card with amount <= 100 in 10 min' });
add('f.tr_max_60m',   { types: ['TRANSFER'], key: 'account_id', win: 60, cur: false, agg: 'max', field: 'amount', desc: 'largest amount among earlier transfers of the same account in 60 min; missing if none' });

// ---- latest-event features (no window) ----
const since = (name, types, key, filter, desc) => add(name, { types, key, win: null, cur: false, agg: 'minsSince', filter, desc });
since('f.mins_since_device_change', ['DEVICE_CHANGE'], 'customer.id', null, 'whole minutes since the latest device change of the same customer; missing if none');
since('f.mins_since_fail', ['LOGIN'], 'customer.id', e => e.success === false, 'whole minutes since the latest FAILED login of the same customer; missing if none');
since('f.mins_since_login', ['LOGIN'], 'customer.id', e => e.success === true, 'whole minutes since the latest SUCCESSFUL login of the same customer; missing if none');
since('f.mins_since_out', OUT, 'account_id', null, 'whole minutes since the latest outgoing payment (transfer, MFS cash-out, card, bill) of the same account; missing if none');
since('f.mins_since_reset', ['PASSWORD_RESET'], 'customer.id', null, 'whole minutes since the latest password reset of the same customer; missing if none');
since('f.mins_since_sim_swap', ['SIM_SWAP'], 'customer.id', null, 'whole minutes since the latest SIM swap of the same customer; missing if none');
const latest = (name, types, key, field, desc) => add(name, { types, key, win: null, cur: false, agg: 'latestField', field, desc });
latest('f.last_memo', ['TRANSFER'], 'account_id', 'memo', 'memo of the latest earlier transfer of the same account; missing if none or no memo');
latest('f.last_out_memo', ['TRANSFER', 'MFS_CASHOUT'], 'account_id', 'memo', 'memo of the latest earlier transfer or MFS cash-out of the same account; missing if none or no memo');
latest('f.last_reset_method', ['PASSWORD_RESET'], 'customer.id', 'method', 'method of the latest password reset of the same customer; missing if none');
latest('f.new_device', ['DEVICE_CHANGE'], 'customer.id', 'new_device_id', 'new_device_id of the latest device change of the same customer; missing if none');

const BUILTINS = {
  'account.balance': 'integer: spendable balance of account_id just before this event (money-out only)',
  'txn.hour': 'integer 0-23: Dhaka hour of the event (money-out only)',
  'txn.geo_is_home': 'boolean: geo equals customer.home_geo (money-out events carrying geo)',
  'txn.amount_pct_of_monthly_avg': 'integer: floor(amount*100/max(1,avg_monthly_out)) (money-out only)',
  'counterparty.is_new': 'boolean: transfer to a payee never paid before (first_seen null); transfers only',
  'counterparty.first_seen_days': 'integer: days ago (Dhaka calendar) the customer first paid this payee; missing if never; transfers only',
  'counterparty.confirmed_fraud': 'boolean: analysts confirmed this payee as fraudster; transfers only',
  'counterparty.mins_since_beneficiary_add': 'integer: whole minutes since this customer added this payee as beneficiary; missing if never; transfers only',
};

const EVENT_FIELDS = ['type','amount','account_id','customer.id','customer.segment','customer.age_band','customer.account_age_days','customer.last_active_days','customer.avg_monthly_out','customer.home_geo','geo','device_id','rail','memo','counterparty.account_id','counterparty.bank','counterparty.name','counterparty.first_seen','agent_id','card_id','merchant.id','merchant.category','merchant.country','entry_mode','biller_category','source','source_country','success','old_device_id','new_device_id','method','beneficiary.account_id','beneficiary.bank','beneficiary.name','ref_seq','verdict'];

module.exports = { FEATURES: F, BUILTINS, EVENT_FIELDS, OUT_TYPES: OUT };
