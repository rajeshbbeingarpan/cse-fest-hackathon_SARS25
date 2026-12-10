"use strict";

const ALL_EVENT_TYPES = new Set([
  "ANALYST_VERDICT",
  "BENEFICIARY_ADD",
  "BILL_PAY",
  "CARD_TXN",
  "DEVICE_CHANGE",
  "LOGIN",
  "MFS_CASHOUT",
  "PASSWORD_RESET",
  "REMITTANCE_IN",
  "RULES_UPDATE",
  "SALARY_CREDIT",
  "SESSION_END",
  "SESSION_START",
  "SIM_SWAP",
  "TRANSFER",
]);

const AUTH_EVENT_TYPES = new Set([
  "LOGIN",
  "SIM_SWAP",
  "DEVICE_CHANGE",
  "PASSWORD_RESET",
]);

const VALID_SEGMENTS = new Set([
  "STUDENT",
  "SALARIED",
  "BUSINESS",
  "ELDERLY",
  "EXPAT_FAMILY",
  "GENERAL",
]);

const VALID_AGE_BANDS = new Set([
  "18-25",
  "26-35",
  "36-45",
  "46-59",
  "60+",
]);

// Whole seconds, Bangladesh Standard Time (+06:00)
const TS_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;

class AuthValidationError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = "AuthValidationError";
    this.code = code;
    this.status = status;
  }

  toResponse() {
    return { status: this.status, body: { error: this.code } };
  }
}

function isPlainObject(val) {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isStrictNonNegInt(val) {
  return typeof val === "number" && Number.isInteger(val) && val >= 0;
}

function requireField(obj, key) {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null || obj[key] === undefined) {
    throw new AuthValidationError("MISSING_FIELD", 400);
  }
  return obj[key];
}

/**
 * Parses and validates YYYY-MM-DDTHH:MM:SS+06:00 into Unix epoch seconds.
 * Rejects impossible calendar dates (e.g., 2026-02-30).
 */
function parseTimestamp(ts) {
  if (typeof ts !== "string") {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  const match = TS_REGEX.exec(ts);
  if (!match) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }

  const utcDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }

  // Subtract 6 hours to convert +06:00 local clock to UTC epoch seconds
  return Math.floor(utcDate.getTime() / 1000) - 6 * 3600;
}

/**
 * Validates the common event envelope. Returns parsed tsSec and receivedAtSec.
 */
function validateEnvelope(event) {
  if (!isPlainObject(event)) {
    throw new AuthValidationError("MALFORMED_JSON", 400);
  }

  const sessionId = requireField(event, "session_id");
  const seq = requireField(event, "seq");
  const type = requireField(event, "type");
  const ts = requireField(event, "ts");
  const receivedAt = requireField(event, "received_at");

  if (typeof sessionId !== "string") {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  if (typeof type !== "string") {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  if (!ALL_EVENT_TYPES.has(type)) {
    throw new AuthValidationError("UNKNOWN_TYPE", 400);
  }

  const tsSec = parseTimestamp(ts);
  const receivedAtSec = parseTimestamp(receivedAt);
  if (receivedAtSec < tsSec) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }

  return { tsSec, receivedAtSec };
}

/**
 * Validates the required customer block on customer-scoped events.
 */
function validateCustomer(customer) {
  if (!isPlainObject(customer)) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }

  const id = requireField(customer, "id");
  const segment = requireField(customer, "segment");
  const ageBand = requireField(customer, "age_band");
  const accountAgeDays = requireField(customer, "account_age_days");
  const lastActiveDays = requireField(customer, "last_active_days");
  const avgMonthlyOut = requireField(customer, "avg_monthly_out");
  const homeGeo = requireField(customer, "home_geo");

  if (typeof id !== "string" || typeof homeGeo !== "string") {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  if (typeof segment !== "string" || !VALID_SEGMENTS.has(segment)) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  if (typeof ageBand !== "string" || !VALID_AGE_BANDS.has(ageBand)) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  if (!isStrictNonNegInt(accountAgeDays)) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  if (!isStrictNonNegInt(lastActiveDays)) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
  if (!isStrictNonNegInt(avgMonthlyOut)) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }
}

/**
 * Validates LOGIN, SIM_SWAP, DEVICE_CHANGE, or PASSWORD_RESET payloads.
 * Extra unknown fields are intentionally ignored per specification.
 */
function validateAuthEvent(event) {
  const { tsSec } = validateEnvelope(event);
  const { type } = event;

  if (!AUTH_EVENT_TYPES.has(type)) {
    throw new AuthValidationError("INVALID_FIELD", 400);
  }

  const customer = requireField(event, "customer");
  validateCustomer(customer);

  if (type === "LOGIN") {
    const deviceId = requireField(event, "device_id");
    const geo = requireField(event, "geo");
    const success = requireField(event, "success");

    if (typeof deviceId !== "string" || typeof geo !== "string") {
      throw new AuthValidationError("INVALID_FIELD", 400);
    }
    if (typeof success !== "boolean") {
      throw new AuthValidationError("INVALID_FIELD", 400);
    }
  } else if (type === "SIM_SWAP") {
    // Only envelope + customer block required
  } else if (type === "DEVICE_CHANGE") {
    const oldDeviceId = requireField(event, "old_device_id");
    const newDeviceId = requireField(event, "new_device_id");

    if (typeof oldDeviceId !== "string" || typeof newDeviceId !== "string") {
      throw new AuthValidationError("INVALID_FIELD", 400);
    }
  } else if (type === "PASSWORD_RESET") {
    const deviceId = requireField(event, "device_id");
    const method = requireField(event, "method");

    if (typeof deviceId !== "string" || typeof method !== "string") {
      throw new AuthValidationError("INVALID_FIELD", 400);
    }
  }

  return { tsSec };
}

module.exports = {
  ALL_EVENT_TYPES,
  AUTH_EVENT_TYPES,
  VALID_SEGMENTS,
  VALID_AGE_BANDS,
  AuthValidationError,
  parseTimestamp,
  validateEnvelope,
  validateCustomer,
  validateAuthEvent,
};