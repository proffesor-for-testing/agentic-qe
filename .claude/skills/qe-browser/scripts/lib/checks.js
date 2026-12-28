// qe-browser: single source of truth for assertion check validation.
//
// assert.js (runCheck) and batch.js (pre-validation of assert steps) both
// use validateCheck, so a plan that batch.js accepts is exactly a plan whose
// checks assert.js will evaluate. Any check rejected here is rejected by
// both entry points without touching the browser engine (#1625).

'use strict';

const ELEMENT_COUNT_OPS = new Set(['==', '>=', '<=', '>', '<']);

const isString = (v) => typeof v === 'string';
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const isStringOrNull = (v) => v === null || typeof v === 'string';
// Accepts 5 and "5" (both worked historically via Number()), rejects
// booleans, null, '' and anything that does not convert to a finite number.
const isNumeric = (v) =>
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));

const RULES = {
  string: [isString, 'must be a string'],
  selector: [isNonEmptyString, 'must be a non-empty string'],
  stringOrNull: [isStringOrNull, 'must be a string or null'],
  number: [isNumeric, 'must be a finite number'],
};

// Required fields per check kind. Falsy-but-valid values ('' for text,
// 0 for count) are accepted; only missing or wrongly typed fields fail.
const CHECK_FIELDS = {
  url_contains: { text: 'string' },
  url_equals: { url: 'string' },
  text_visible: { text: 'string' },
  text_hidden: { text: 'string' },
  selector_visible: { selector: 'selector' },
  selector_hidden: { selector: 'selector' },
  value_equals: { selector: 'selector', value: 'string' },
  attribute_equals: { selector: 'selector', attribute: 'selector', value: 'stringOrNull' },
  no_console_errors: {},
  no_failed_requests: {},
  response_status: { url: 'string', status: 'number' },
  request_url_seen: { url: 'string' },
  console_message_matches: { pattern: 'string' },
  element_count: { selector: 'selector', count: 'number' },
  title_matches: { pattern: 'string' },
  page_source_contains: { text: 'string' },
};

const CHECK_KINDS = new Set(Object.keys(CHECK_FIELDS));

/**
 * Validate one assertion check.
 * @param {unknown} check
 * @returns {string|null} a human-readable reason, or null when valid
 */
function validateCheck(check) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) {
    return 'check must be an object';
  }
  if (!CHECK_KINDS.has(check.kind)) {
    return `unknown check kind: ${check.kind}`;
  }
  for (const [field, rule] of Object.entries(CHECK_FIELDS[check.kind])) {
    const [isValid, description] = RULES[rule];
    if (!Object.hasOwn(check, field)) return `${check.kind}: missing "${field}"`;
    if (!isValid(check[field])) return `${check.kind}: "${field}" ${description}`;
  }
  if (check.kind === 'element_count' && check.op !== undefined && !ELEMENT_COUNT_OPS.has(check.op)) {
    return `element_count: "op" must be one of ${[...ELEMENT_COUNT_OPS].join(', ')}`;
  }
  return null;
}

/**
 * Validate a list of checks: must be a non-empty array of valid checks.
 * @param {unknown} checks
 * @param {string} arrayError message used when `checks` is not an array
 * @param {{ elements?: boolean }} [options] elements=false checks only the list shape
 * @returns {string|null}
 */
function validateCheckList(checks, arrayError, { elements = true } = {}) {
  if (!Array.isArray(checks)) return arrayError;
  if (checks.length === 0) return 'checks must contain at least one assertion';
  if (!elements) return null;
  const errors = [];
  checks.forEach((check, i) => {
    const err = validateCheck(check);
    if (err) errors.push(`checks[${i}]: ${err}`);
  });
  return errors.length > 0 ? errors.join('; ') : null;
}

module.exports = { CHECK_KINDS, CHECK_FIELDS, ELEMENT_COUNT_OPS, validateCheck, validateCheckList };
