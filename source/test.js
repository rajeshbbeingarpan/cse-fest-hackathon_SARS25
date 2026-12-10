"use strict";

const assert = require("node:assert/strict");
const {
  AuthSessionStore,
  AuthValidationError,
  isAuthEvent,
  handleAuthEvent,
} = require("./index");

const BASE_CUSTOMER = {
  id: "C-113",
  segment: "SALARIED",
  age_band: "26-35",
  avg_monthly_out: 30000,
  home_geo: "Rajshahi",
  account_age_days: 1460,
  last_active_days: 1,
};

function testNight0Replay() {
  const store = new AuthSessionStore();
  store.initSession("S-014");

  const seq2 = {
    session_id: "S-014",
    seq: 2,
    received_at: "2026-12-10T22:40:02+06:00",
    ts: "2026-12-10T22:40:00+06:00",
    type: "LOGIN",
    customer: BASE_CUSTOMER,
    device_id: "D-ff02",
    geo: "Dhaka",
    success: false,
  };
  const seq3 = {
    session_id: "S-014",
    seq: 3,
    received_at: "2026-12-10T23:06:10+06:00",
    ts: "2026-12-10T23:03:00+06:00",
    type: "LOGIN",
    customer: BASE_CUSTOMER,
    device_id: "D-ff02",
    geo: "Dhaka",
    success: false,
  };
  const seq4 = {
    session_id: "S-014",
    seq: 4,
    received_at: "2026-12-10T23:05:04+06:00",
    ts: "2026-12-10T23:05:00+06:00",
    type: "SIM_SWAP",
    customer: BASE_CUSTOMER,
  };

  for (const ev of [seq2, seq3, seq4]) {
    assert.equal(isAuthEvent(ev.type), true);
    const res = handleAuthEvent(ev, store);
    assert.deepEqual(res, {
      status: 200,
      body: {
        decision: "ACK",
        reason_codes: ["NONE"],
        matched_rules: [],
        actions: [],
      },
    });
  }

  const seq6Transfer = {
    session_id: "S-014",
    seq: 6,
    received_at: "2026-12-10T23:20:03+06:00",
    ts: "2026-12-10T23:20:00+06:00",
    type: "TRANSFER",
    customer: BASE_CUSTOMER,
    device_id: "D-ff02",
    amount: 15000,
  };

  const facts = store.computeFeatures(
    "S-014",
    ["f.mins_since_sim_swap", "f.failed_logins_45m", "f.failed_25m", "f.dev_fail_30m"],
    seq6Transfer
  );

  assert.equal(facts["f.mins_since_sim_swap"], 15);
  assert.equal(facts["f.failed_logins_45m"], 2);
  assert.equal(facts["f.failed_25m"], 1);   // seq3 is 17m ago, seq2 is 40m ago
  assert.equal(facts["f.dev_fail_30m"], 1); // seq3 is 17m ago
}

function testAllFeaturesAndBoundaries() {
  const store = new AuthSessionStore();
  store.initSession("S-TEST");

  // Exact boundary: 20m00s before 23:20:00 is 23:00:00 (must count)
  handleAuthEvent({
    session_id: "S-TEST",
    seq: 2,
    ts: "2026-12-10T23:00:00+06:00",
    received_at: "2026-12-10T23:00:01+06:00",
    type: "LOGIN",
    customer: BASE_CUSTOMER,
    device_id: "D-1",
    geo: "Dhaka",
    success: false,
  }, store);

  // Just outside 20m: 22:59:59 is 20m01s before 23:20:00 (must NOT count in 20m, DOES count in 25m)
  handleAuthEvent({
    session_id: "S-TEST",
    seq: 3,
    ts: "2026-12-10T22:59:59+06:00",
    received_at: "2026-12-10T23:00:00+06:00",
    type: "LOGIN",
    customer: BASE_CUSTOMER,
    device_id: "D-2",
    geo: "Dhaka",
    success: false,
  }, store);

  // Successful login 4m59s before 23:20:00 -> floor(299/60) = 4
  handleAuthEvent({
    session_id: "S-TEST",
    seq: 4,
    ts: "2026-12-10T23:15:01+06:00",
    received_at: "2026-12-10T23:15:02+06:00",
    type: "LOGIN",
    customer: BASE_CUSTOMER,
    device_id: "D-2",
    geo: "Dhaka",
    success: true,
    extra_ignored_field: "should be ignored",
  }, store);

  // Another customer on same device D-1
  handleAuthEvent({
    session_id: "S-TEST",
    seq: 5,
    ts: "2026-12-10T23:16:00+06:00",
    received_at: "2026-12-10T23:16:01+06:00",
    type: "LOGIN",
    customer: { ...BASE_CUSTOMER, id: "C-999" },
    device_id: "D-1",
    geo: "Dhaka",
    success: true,
  }, store);

  // Device change & password reset
  handleAuthEvent({
    session_id: "S-TEST",
    seq: 6,
    ts: "2026-12-10T23:10:00+06:00",
    received_at: "2026-12-10T23:10:01+06:00",
    type: "DEVICE_CHANGE",
    customer: BASE_CUSTOMER,
    old_device_id: "D-1",
    new_device_id: "D-NEW",
  }, store);

  handleAuthEvent({
    session_id: "S-TEST",
    seq: 7,
    ts: "2026-12-10T23:12:00+06:00",
    received_at: "2026-12-10T23:12:01+06:00",
    type: "PASSWORD_RESET",
    customer: BASE_CUSTOMER,
    device_id: "D-NEW",
    method: "CALL_CENTER",
  }, store);

  // Prior large transfer on D-1
  store.recordEvent("S-TEST", {
    session_id: "S-TEST",
    seq: 8,
    ts: "2026-12-10T23:18:00+06:00",
    type: "TRANSFER",
    customer: BASE_CUSTOMER,
    device_id: "D-1",
    amount: 10000,
  });

  const transferNow = {
    session_id: "S-TEST",
    seq: 9,
    ts: "2026-12-10T23:20:00+06:00",
    type: "TRANSFER",
    customer: BASE_CUSTOMER,
    device_id: "D-1",
    amount: 25000,
  };

  assert.equal(store.computeFeature("S-TEST", "f.failed_logins_20m", transferNow), 1);
  assert.equal(store.computeFeature("S-TEST", "f.failed_25m", transferNow), 2);
  assert.equal(store.computeFeature("S-TEST", "f.devices_60m", transferNow), 2);
  assert.equal(store.computeFeature("S-TEST", "f.dev_people_60m", transferNow), 2);
  assert.equal(store.computeFeature("S-TEST", "f.dev_big_60m", transferNow), 1);
  assert.equal(store.computeFeature("S-TEST", "f.mins_since_login", transferNow), 4);
  assert.equal(store.computeFeature("S-TEST", "f.mins_since_device_change", transferNow), 10);
  assert.equal(store.computeFeature("S-TEST", "f.mins_since_reset", transferNow), 8);
  assert.equal(store.computeFeature("S-TEST", "f.new_device", transferNow), "D-NEW");
  assert.equal(store.computeFeature("S-TEST", "f.last_reset_method", transferNow), "CALL_CENTER");
  assert.equal(store.computeFeature("S-TEST", "f.mins_since_sim_swap", transferNow), null);

  // Missing device_id on CARD_TXN must return null (NOT 0)
  const cardTxn = {
    session_id: "S-TEST",
    seq: 10,
    ts: "2026-12-10T23:20:00+06:00",
    type: "CARD_TXN",
    customer: BASE_CUSTOMER,
    amount: 500,
  };
  assert.equal(store.computeFeature("S-TEST", "f.dev_fail_30m", cardTxn), null);
  assert.equal(store.computeFeature("S-TEST", "f.dev_people_60m", cardTxn), null);
  assert.equal(store.computeFeature("S-TEST", "f.dev_big_60m", cardTxn), null);
}

function testValidationErrorsAndIsolation() {
  const store = new AuthSessionStore();
  store.initSession("S-A");
  store.initSession("S-B");

  // Strict boolean check: "false" string must fail with INVALID_FIELD
  assert.throws(
    () =>
      handleAuthEvent({
        session_id: "S-A",
        seq: 2,
        ts: "2026-12-10T23:00:00+06:00",
        received_at: "2026-12-10T23:00:01+06:00",
        type: "LOGIN",
        customer: BASE_CUSTOMER,
        device_id: "D-1",
        geo: "Dhaka",
        success: "false",
      }, store),
    (err) => err instanceof AuthValidationError && err.code === "INVALID_FIELD" && err.status === 400
  );

  // Missing field (null) must fail with MISSING_FIELD
  assert.throws(
    () =>
      handleAuthEvent({
        session_id: "S-A",
        seq: 2,
        ts: "2026-12-10T23:00:00+06:00",
        received_at: "2026-12-10T23:00:01+06:00",
        type: "PASSWORD_RESET",
        customer: BASE_CUSTOMER,
        device_id: "D-1",
        method: null,
      }, store),
    (err) => err instanceof AuthValidationError && err.code === "MISSING_FIELD" && err.status === 400
  );

  // Impossible calendar date must fail with INVALID_FIELD
  assert.throws(
    () =>
      handleAuthEvent({
        session_id: "S-A",
        seq: 2,
        ts: "2026-02-30T23:00:00+06:00",
        received_at: "2026-02-30T23:00:01+06:00",
        type: "SIM_SWAP",
        customer: BASE_CUSTOMER,
      }, store),
    (err) => err instanceof AuthValidationError && err.code === "INVALID_FIELD" && err.status === 400
  );

  // received_at earlier than ts must fail with INVALID_FIELD
  assert.throws(
    () =>
      handleAuthEvent({
        session_id: "S-A",
        seq: 2,
        ts: "2026-12-10T23:00:05+06:00",
        received_at: "2026-12-10T23:00:00+06:00",
        type: "SIM_SWAP",
        customer: BASE_CUSTOMER,
      }, store),
    (err) => err instanceof AuthValidationError && err.code === "INVALID_FIELD" && err.status === 400
  );

  // Invalid events must not have been stored
  assert.equal(store.getHistory("S-A").length, 0);

  // Isolation check: SIM_SWAP in S-A must not appear in S-B
  handleAuthEvent({
    session_id: "S-A",
    seq: 2,
    ts: "2026-12-10T23:00:00+06:00",
    received_at: "2026-12-10T23:00:01+06:00",
    type: "SIM_SWAP",
    customer: BASE_CUSTOMER,
  }, store);

  const transferInB = {
    session_id: "S-B",
    seq: 3,
    ts: "2026-12-10T23:10:00+06:00",
    type: "TRANSFER",
    customer: BASE_CUSTOMER,
    device_id: "D-1",
    amount: 1000,
  };
  assert.equal(store.computeFeature("S-B", "f.mins_since_sim_swap", transferInB), null);
}

testNight0Replay();
testAllFeaturesAndBoundaries();
testValidationErrorsAndIsolation();
console.log("All auth module tests passed!");