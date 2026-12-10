"use strict";

const { parseTimestamp } = require("./authValidation");
const { computeAuthFeature, computeRequestedAuthFeatures } = require("./authFeatures");

const TRACKED_TYPES = new Set([
  "LOGIN",
  "SIM_SWAP",
  "DEVICE_CHANGE",
  "PASSWORD_RESET",
  "TRANSFER",
  "MFS_CASHOUT",
]);

class AuthSessionStore {
  constructor() {
    /** @type {Map<string, Array<object>>} */
    this.sessions = new Map();
  }

  initSession(sessionId) {
    this.sessions.set(sessionId, []);
  }

  hasSession(sessionId) {
    return this.sessions.has(sessionId);
  }

  clearSession(sessionId) {
    this.sessions.delete(sessionId);
  }

  /**
   * Records a valid, ordered, non-duplicate event into the session's history.
   * Call this AFTER computing features for a money event (since current event
   * never counts for auth/device features).
   */
  recordEvent(sessionId, event, precomputedTsSec = null) {
    if (!TRACKED_TYPES.has(event.type)) {
      return;
    }

    let history = this.sessions.get(sessionId);
    if (!history) {
      history = [];
      this.sessions.set(sessionId, history);
    }

    const tsSec = typeof precomputedTsSec === "number"
      ? precomputedTsSec
      : parseTimestamp(event.ts);

    // Store a compact snapshot so external mutations cannot corrupt history
    history.push({
      seq: event.seq,
      type: event.type,
      ts: event.ts,
      _tsSec: tsSec,
      customer: event.customer ? { id: event.customer.id } : null,
      device_id: event.device_id !== undefined ? event.device_id : null,
      success: event.success,
      new_device_id: event.new_device_id !== undefined ? event.new_device_id : null,
      method: event.method !== undefined ? event.method : null,
      amount: event.amount,
    });
  }

  getHistory(sessionId) {
    return this.sessions.get(sessionId) || [];
  }

  computeFeature(sessionId, featureName, currentEvent) {
    return computeAuthFeature(featureName, currentEvent, this.getHistory(sessionId));
  }

  computeFeatures(sessionId, featureNames, currentEvent) {
    return computeRequestedAuthFeatures(featureNames, currentEvent, this.getHistory(sessionId));
  }
}

module.exports = {
  AuthSessionStore,
};