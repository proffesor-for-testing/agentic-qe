/**
 * MCP contract goldens — response contract, assertion DSL and comparison.
 *
 * Pure functions (no I/O) so they are unit-tested directly
 * (tests/unit/scripts/mcp-contract-goldens.test.ts).
 */

// A V8 stack frame after a real or a JSON-escaped ("\\n") newline.
const STACK_FRAME = /(?:\n|\\n)\s*at\s+\S[^\n]*?(?::\d+:\d+\)?|\(native\))/;

/**
 * Parse one JSON-RPC response to a tools/call into a classified result.
 * outcome: 'success' | 'tool-error' | 'rpc-error' | 'malformed'
 */
export function classifyResponse(response) {
  if (response && response.error !== undefined) {
    return { outcome: 'rpc-error', payload: { rpcError: response.error }, raw: response };
  }
  const content = response?.result?.content;
  const text = Array.isArray(content) && content[0] && typeof content[0].text === 'string' ? content[0].text : undefined;
  let payload;
  try { payload = text === undefined ? undefined : JSON.parse(text); } catch { payload = undefined; }
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && typeof payload.success === 'boolean') {
    return { outcome: payload.success ? 'success' : 'tool-error', payload, text, isError: response.result.isError === true, raw: response };
  }
  return { outcome: 'malformed', payload: payload ?? { text }, text, isError: response?.result?.isError === true, raw: response };
}

/**
 * Contract checks that every tools/call response must satisfy, whatever the
 * tool. Returns a list of violation strings (empty = contract holds).
 */
export function checkEnvelope(response, classified) {
  const violations = [];
  if (!response || response.jsonrpc !== '2.0') violations.push('envelope: jsonrpc must be "2.0"');
  const hasResult = response && response.result !== undefined;
  const hasError = response && response.error !== undefined;
  if (hasResult === hasError) violations.push('envelope: exactly one of result/error must be present');
  if (hasError) {
    if (!Number.isInteger(response.error.code)) violations.push('rpc-error: code must be an integer');
    if (typeof response.error.message !== 'string' || !response.error.message) violations.push('rpc-error: message must be a non-empty string');
    if (STACK_FRAME.test(JSON.stringify(response.error))) violations.push('rpc-error: leaks a stack trace');
    return violations;
  }
  const content = response?.result?.content;
  if (!Array.isArray(content) || content.length === 0) {
    violations.push('result: content must be a non-empty array');
    return violations;
  }
  for (const [i, item] of content.entries()) {
    if (item?.type !== 'text' || typeof item.text !== 'string') violations.push(`result: content[${i}] must be {type:"text", text:string}`);
  }
  if (classified.outcome === 'malformed') {
    violations.push('payload: content[0].text must be a JSON object with a boolean "success"');
    return violations;
  }
  const failed = classified.payload.success === false;
  if (classified.isError !== failed) violations.push(`result: isError (${classified.isError}) must equal success === false (${failed})`);
  if (failed && (typeof classified.payload.error !== 'string' || !classified.payload.error.trim())) {
    violations.push('tool-error: payload.error must be a non-empty string');
  }
  if (STACK_FRAME.test(classified.text ?? '')) violations.push('payload: leaks a stack trace');
  return violations;
}

/** Read a dot path ("data.items[0].name", "rpcError.code"); '' is the root. */
export function getPath(value, path) {
  if (!path) return value;
  let cur = value;
  for (const part of path.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

function sizeOf(value) {
  if (Array.isArray(value) || typeof value === 'string') return value.length;
  if (value && typeof value === 'object') return Object.keys(value).length;
  return undefined;
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

const OPS = {
  eq: (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected),
  neq: (actual, expected) => JSON.stringify(actual) !== JSON.stringify(expected),
  type: (actual, expected) => [].concat(expected).includes(typeOf(actual)),
  exists: actual => actual !== undefined,
  absent: actual => actual === undefined,
  length: (actual, expected) => sizeOf(actual) === expected,
  maxLength: (actual, expected) => sizeOf(actual) !== undefined && sizeOf(actual) <= expected,
  minLength: (actual, expected) => sizeOf(actual) !== undefined && sizeOf(actual) >= expected,
  lte: (actual, expected) => typeof actual === 'number' && actual <= expected,
  gte: (actual, expected) => typeof actual === 'number' && actual >= expected,
  oneOf: (actual, expected) => expected.some(option => JSON.stringify(option) === JSON.stringify(actual)),
  match: (actual, expected) => typeof actual === 'string' && new RegExp(expected, 'i').test(actual),
  notMatch: (actual, expected) => typeof actual !== 'string' || !new RegExp(expected, 'i').test(actual),
  /** Nothing reported: undefined, null, 0, false, '', [] or {}. */
  empty: actual => actual === undefined || actual === null || actual === 0 || actual === false || sizeOf(actual) === 0,
  /** Every number anywhere under the path is 0 (counts/scores on an empty project). */
  allZero: actual => numbersIn(actual).every(n => n === 0),
};

function numbersIn(value, out = []) {
  if (typeof value === 'number') out.push(value);
  else if (Array.isArray(value)) value.forEach(item => numbersIn(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => numbersIn(item, out));
  return out;
}

export const ASSERTION_OPS = Object.keys(OPS);

/** Evaluate assertion objects {path, op, value?, why?}; returns failures. */
export function runAssertions(payload, assertions = []) {
  const failures = [];
  for (const assertion of assertions) {
    const op = OPS[assertion.op];
    if (!op) { failures.push(`unknown assertion op "${assertion.op}"`); continue; }
    const actual = getPath(payload, assertion.path);
    if (!op(actual, assertion.value)) {
      const shown = JSON.stringify(actual);
      failures.push(`${assertion.path || '<root>'} ${assertion.op}${'value' in assertion ? ' ' + JSON.stringify(assertion.value) : ''} — got ${shown === undefined ? 'undefined' : shown.slice(0, 200)}${assertion.why ? ` (${assertion.why})` : ''}`);
    }
  }
  return failures;
}

/** Type skeleton used by compare:"shape" (keys and value types, not values). */
export function shapeOf(value) {
  if (Array.isArray(value)) return value.length === 0 ? '[]' : [shapeOf(value[0])];
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = shapeOf(value[key]);
    return out;
  }
  return typeOf(value);
}

/** List up to `limit` paths where two JSON values differ. */
export function diffPaths(expected, actual, path = '', out = [], limit = 12) {
  if (out.length >= limit) return out;
  const te = typeOf(expected);
  const ta = typeOf(actual);
  if (te !== ta) { out.push(`${path || '<root>'}: expected ${te} ${JSON.stringify(expected)?.slice(0, 120)}, got ${ta} ${JSON.stringify(actual)?.slice(0, 120)}`); return out; }
  if (te === 'array') {
    if (expected.length !== actual.length) out.push(`${path || '<root>'}: expected ${expected.length} items, got ${actual.length}`);
    for (let i = 0; i < Math.min(expected.length, actual.length); i++) diffPaths(expected[i], actual[i], `${path}[${i}]`, out, limit);
    return out;
  }
  if (te === 'object') {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      const child = path ? `${path}.${key}` : key;
      if (!(key in actual)) out.push(`${child}: missing (expected ${JSON.stringify(expected[key])?.slice(0, 120)})`);
      else if (!(key in expected)) out.push(`${child}: unexpected (got ${JSON.stringify(actual[key])?.slice(0, 120)})`);
      else diffPaths(expected[key], actual[key], child, out, limit);
      if (out.length >= limit) break;
    }
    return out;
  }
  if (expected !== actual) out.push(`${path || '<root>'}: expected ${JSON.stringify(expected)?.slice(0, 120)}, got ${JSON.stringify(actual)?.slice(0, 120)}`);
  return out;
}

/**
 * Replace each listed path with "<ignored>" (per-case `ignore`, each with a
 * documented reason in the manifest). Returns a copy; missing paths are left out.
 */
export function ignorePaths(payload, paths = []) {
  if (!paths.length) return payload;
  const copy = JSON.parse(JSON.stringify(payload));
  for (const { path } of paths) {
    const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.');
    const last = parts.pop();
    const parent = getPath(copy, parts.join('.'));
    if (parent && typeof parent === 'object' && last in parent) parent[last] = '<ignored>';
  }
  return copy;
}

/**
 * What is stored in (and compared against) the golden for one case:
 * compare "exact" keeps the normalized payload, "shape" only its type
 * skeleton, "outcome" only success / tool-error / rpc-error.
 */
export function goldenView(classified, compare) {
  if (compare === 'shape') return { outcome: classified.outcome, shape: shapeOf(classified.payload) };
  if (compare === 'outcome') return { outcome: classified.outcome };
  return { outcome: classified.outcome, payload: classified.payload };
}
