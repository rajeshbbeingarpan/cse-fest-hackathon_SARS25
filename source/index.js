"use strict";

const {
  AUTH_EVENT_TYPES,
  AuthValidationError,
  parseTimestamp,
  validateEnvelope,
  validateCustomer,
  validateAuthEvent,
} = require("./authValidation");

const {
  AUTH_FEATURE_NAMES,
  isAuthFeature,
  computeAuthFeature,
  computeRequestedAuthFeatures,
} = require("./authFeatures");

const { AuthSessionStore } = require("./authStore");

function isAuthEvent(eventType) {
  return AUTH_EVENT_TYPES.has(eventType);
}

function createAckResponse() {
  return {
    decision: "ACK",
    reason_codes: ["NONE"],
    matched_rules: [],
    actions: [],
  };
}

/**
 * Validates an incoming auth event (LOGIN, SIM_SWAP, DEVICE_CHANGE, PASSWORD_RESET),
 * records it in the session store, and returns the exact HTTP 200 ACK response.
 *
 * Throws AuthValidationError (status 400) if invalid — in that case nothing is stored.
 */
function handleAuthEvent(event, authStore) {
  const { tsSec } = validateAuthEvent(event);

  if (authStore) {
    authStore.recordEvent(event.session_id, event, tsSec);
  }

  return {
    status: 200,
    body: createAckResponse(),
  };
}

module.exports = {
  AUTH_EVENT_TYPES,
  AUTH_FEATURE_NAMES,
  AuthValidationError,
  AuthSessionStore,
  isAuthEvent,
  isAuthFeature,
  parseTimestamp,
  validateEnvelope,
  validateCustomer,
  validateAuthEvent,
  computeAuthFeature,
  computeRequestedAuthFeatures,
  createAckResponse,
  handleAuthEvent,
};