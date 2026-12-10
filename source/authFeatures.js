"use strict";

const { parseTimestamp } = require("./authValidation");

const FAILED_LOGIN_WINDOWS = {
  "f.failed_25m": 25,
  "f.failed_logins_20m": 20,
  "f.failed_logins_30m": 30,
  "f.failed_logins_45m": 45,
  "f.failed_logins_60m": 60,
};

const MINS_SINCE_SPECS = {
  "f.mins_since_sim_swap": { type: "SIM_SWAP", reqSuccess: null },
  "f.mins_since_device_change": { type: "DEVICE_CHANGE", reqSuccess: null },
  "f.mins_since_reset": { type: "PASSWORD_RESET", reqSuccess: null },
  "f.mins_since_login": { type: "LOGIN", reqSuccess: true },
  "f.mins_since_fail": { type: "LOGIN", reqSuccess: false },
};

const AUTH_FEATURE_NAMES = new Set([
  ...Object.keys(FAILED_LOGIN_WINDOWS),
  ...Object.keys(MINS_SINCE_SPECS),
  "f.dev_fail_30m",
  "f.dev_big_60m",
  "f.devices_60m",
  "f.dev_people_60m",
  "f.new_device",
  "f.last_reset_method",
]);

function isAuthFeature(featureName) {
  return AUTH_FEATURE_NAMES.has(featureName);
}

function getTsSec(ev) {
  if (typeof ev._tsSec === "number") {
    return ev._tsSec;
  }
  return parseTimestamp(ev.ts);
}

function getCustomerId(ev) {
  if (ev && ev.customer && ev.customer.id !== undefined && ev.customer.id !== null) {
    return ev.customer.id;
  }
  return null;
}

function getDeviceId(ev) {
  if (ev && ev.device_id !== undefined && ev.device_id !== null) {
    return ev.device_id;
  }
  return null;
}

function inWindow(pastSec, curSec, windowMinutes) {
  const delta = curSec - pastSec;
  return delta >= 0 && delta <= windowMinutes * 60;
}

/**
 * Computes a single auth/device feature for currentEvent given earlier
 * processed session events in ascending seq order.
 *
 * Returns null if the feature is missing (e.g., key absent on currentEvent,
 * no matching earlier event for mins_since/latest, or unknown feature name).
 */
function computeAuthFeature(featureName, currentEvent, history) {
  if (!AUTH_FEATURE_NAMES.has(featureName)) {
    return null;
  }

  const curSec = getTsSec(currentEvent);
  const curCustId = getCustomerId(currentEvent);
  const curDeviceId = getDeviceId(currentEvent);

  // 1. Failed logins for the same customer in W minutes
  if (Object.prototype.hasOwnProperty.call(FAILED_LOGIN_WINDOWS, featureName)) {
    if (curCustId === null) return null;
    const windowMins = FAILED_LOGIN_WINDOWS[featureName];
    let count = 0;

    for (let i = 0; i < history.length; i++) {
      const ev = history[i];
      if (
        ev.type === "LOGIN" &&
        ev.success === false &&
        getCustomerId(ev) === curCustId &&
        inWindow(getTsSec(ev), curSec, windowMins)
      ) {
        count++;
      }
    }
    return count;
  }

  // 2. Failed logins on the same device in 30 minutes
  if (featureName === "f.dev_fail_30m") {
    if (curDeviceId === null) return null;
    let count = 0;

    for (let i = 0; i < history.length; i++) {
      const ev = history[i];
      if (
        ev.type === "LOGIN" &&
        ev.success === false &&
        getDeviceId(ev) === curDeviceId &&
        inWindow(getTsSec(ev), curSec, 30)
      ) {
        count++;
      }
    }
    return count;
  }

  // 3. Transfers or MFS cash-outs >= 10000 on the same device in 60 minutes
  if (featureName === "f.dev_big_60m") {
    if (curDeviceId === null) return null;
    let count = 0;

    for (let i = 0; i < history.length; i++) {
      const ev = history[i];
      if (
        (ev.type === "TRANSFER" || ev.type === "MFS_CASHOUT") &&
        getDeviceId(ev) === curDeviceId &&
        typeof ev.amount === "number" &&
        ev.amount >= 10000 &&
        inWindow(getTsSec(ev), curSec, 60)
      ) {
        count++;
      }
    }
    return count;
  }

  // 4. Distinct device_id values on LOGIN for the same customer in 60 minutes
  if (featureName === "f.devices_60m") {
    if (curCustId === null) return null;
    const distinctDevices = new Set();

    for (let i = 0; i < history.length; i++) {
      const ev = history[i];
      if (
        ev.type === "LOGIN" &&
        getCustomerId(ev) === curCustId &&
        inWindow(getTsSec(ev), curSec, 60)
      ) {
        const dev = getDeviceId(ev);
        if (dev !== null) {
          distinctDevices.add(dev);
        }
      }
    }
    return distinctDevices.size;
  }

  // 5. Distinct customer.id values on LOGIN/TRANSFER for the same device in 60 minutes
  if (featureName === "f.dev_people_60m") {
    if (curDeviceId === null) return null;
    const distinctCustomers = new Set();

    for (let i = 0; i < history.length; i++) {
      const ev = history[i];
      if (
        (ev.type === "LOGIN" || ev.type === "TRANSFER") &&
        getDeviceId(ev) === curDeviceId &&
        inWindow(getTsSec(ev), curSec, 60)
      ) {
        const cid = getCustomerId(ev);
        if (cid !== null) {
          distinctCustomers.add(cid);
        }
      }
    }
    return distinctCustomers.size;
  }

  // 6. Minutes since latest matching customer event (history is in ascending seq/ts order)
  if (Object.prototype.hasOwnProperty.call(MINS_SINCE_SPECS, featureName)) {
    if (curCustId === null) return null;
    const { type, reqSuccess } = MINS_SINCE_SPECS[featureName];

    for (let i = history.length - 1; i >= 0; i--) {
      const ev = history[i];
      if (
        ev.type === type &&
        getCustomerId(ev) === curCustId &&
        (reqSuccess === null || ev.success === reqSuccess)
      ) {
        return Math.floor((curSec - getTsSec(ev)) / 60);
      }
    }
    return null;
  }

  // 7. Latest new_device_id from DEVICE_CHANGE for the same customer
  if (featureName === "f.new_device") {
    if (curCustId === null) return null;

    for (let i = history.length - 1; i >= 0; i--) {
      const ev = history[i];
      if (ev.type === "DEVICE_CHANGE" && getCustomerId(ev) === curCustId) {
        return ev.new_device_id !== undefined ? ev.new_device_id : null;
      }
    }
    return null;
  }

  // 8. Latest method from PASSWORD_RESET for the same customer
  if (featureName === "f.last_reset_method") {
    if (curCustId === null) return null;

    for (let i = history.length - 1; i >= 0; i--) {
      const ev = history[i];
      if (ev.type === "PASSWORD_RESET" && getCustomerId(ev) === curCustId) {
        return ev.method !== undefined ? ev.method : null;
      }
    }
    return null;
  }

  return null;
}

/**
 * Computes a map of only the auth/device features requested by enabled rules.
 */
function computeRequestedAuthFeatures(requestedFeatureNames, currentEvent, history) {
  const facts = {};
  for (const name of requestedFeatureNames) {
    if (AUTH_FEATURE_NAMES.has(name)) {
      facts[name] = computeAuthFeature(name, currentEvent, history);
    }
  }
  return facts;
}

module.exports = {
  AUTH_FEATURE_NAMES,
  isAuthFeature,
  computeAuthFeature,
  computeRequestedAuthFeatures,
};