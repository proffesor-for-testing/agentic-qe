/**
 * Agentic QE v3 — eval run record v1 (#1549, eval plan A2 / G3).
 *
 * One JSON object per eval trial, written as a line of
 * `eval-results/<suite>/<served-model>/<sha>.jsonl`. It holds what is needed
 * to re-score or compare a run later: requested and served model, host,
 * judge, commit, skill content hash, case and trial, the full transcript,
 * tool calls, tokens (incl. cache), shadow cost, latency and per-check
 * verdicts.
 *
 * Rule: a value that is not known is `null`, and `missing[<field path>]`
 * says why. A record with a null field and no reason, or a reason for a field
 * that has a value, fails validation. Placeholder model ids ("unknown",
 * "default", "codex-default") are rejected.
 */

export const RUN_RECORD_SCHEMA_VERSION = 1 as const;

export type RunRecordTokenSource = 'host-reported' | 'provider-reported' | 'estimated' | 'unavailable';
export type RunRecordCostSource = 'host-reported' | 'provider-reported' | 'estimated' | 'unavailable';
export type RunRecordServedModelSource =
  | 'host-output'
  | 'host-session-log'
  | 'provider-response'
  | 'unavailable';

export interface RunRecordCheck {
  /** Check kind, e.g. `must_contain`, `must_not_contain`, `must_match_regex`, `reasoning_quality`. */
  kind: string;
  /** Pattern or threshold the check used. */
  target: string;
  passed: boolean;
}

export interface RunRecordToolCall {
  name: string;
  status?: string;
  detail?: string;
}

export interface RunRecordV1 {
  schema_version: typeof RUN_RECORD_SCHEMA_VERSION;
  /** Unique per record. */
  record_id: string;
  /** Shared by every record of one `aqe eval run` invocation. */
  run_id: string;
  /** ISO-8601 time the trial started. */
  started_at: string;
  suite: { name: string; version: string | null };
  case_id: string;
  /** 0 for the first attempt of a case, 1.. for retries. */
  trial_index: number;
  requested_model: string;
  served_model: string | null;
  served_model_source: RunRecordServedModelSource;
  /** Provider/host that ran the trial (e.g. `claude-code`, `codex`, `anthropic`). */
  host: string;
  billing_mode: string | null;
  judge: { id: string; kind: 'deterministic' | 'llm' };
  commit: { sha: string | null; dirty: boolean | null };
  /** `sha256:<hex>` of the skill text sent with the prompt. */
  skill_content_hash: string;
  transcript: {
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    /** True when the provider layer served the response from its cache. */
    response_cached: boolean | null;
  };
  tool_calls: RunRecordToolCall[] | null;
  /**
   * Token counts as the host/provider reported them. `total` is input +
   * output as the provider layer counts them; cache counts are separate.
   * Hosts differ: Claude's `input` excludes cached tokens, Codex's includes
   * them (`cache_read` is then a subset of `input`).
   */
  tokens: {
    input: number | null;
    output: number | null;
    cache_read: number | null;
    cache_write: number | null;
    total: number | null;
    source: RunRecordTokenSource;
  };
  cost: {
    /** API-equivalent cost (what this would cost at list price). */
    shadow_usd: number | null;
    /** What was actually billed for the call (0 on a subscription). */
    billed_usd: number | null;
    source: RunRecordCostSource;
  };
  latency_ms: number | null;
  status: 'completed' | 'error';
  error: string | null;
  verdict: {
    passed: boolean | null;
    reasoning_quality: number | null;
    checks: RunRecordCheck[];
  };
  /** Field path (dot-separated) → why that field is null. */
  missing: Record<string, string>;
}

/**
 * Nullable field paths. Each must have a `missing` reason when null.
 * (`error` is not listed: it is null exactly when status is "completed".)
 */
export const RUN_RECORD_NULLABLE_FIELDS = [
  'suite.version',
  'served_model',
  'billing_mode',
  'commit.sha',
  'commit.dirty',
  'transcript.response_cached',
  'tool_calls',
  'tokens.input',
  'tokens.output',
  'tokens.cache_read',
  'tokens.cache_write',
  'tokens.total',
  'cost.shadow_usd',
  'cost.billed_usd',
  'latency_ms',
  'verdict.passed',
  'verdict.reasoning_quality',
] as const;

/** Model ids that are labels, not models. */
export const PLACEHOLDER_MODEL_IDS = ['', 'unknown', 'default', 'codex-default', 'n/a', 'none'];

const nullableNum = { type: ['number', 'null'], minimum: 0 };
const nullableStr = { type: ['string', 'null'] };

/** JSON Schema (draft 2020-12) for run record v1, for external readers. */
export const RUN_RECORD_V1_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://github.com/proffesor-for-testing/agentic-qe/schemas/eval-run-record-v1.json',
  title: 'AQE eval run record v1',
  type: 'object',
  additionalProperties: false,
  required: [
    'schema_version', 'record_id', 'run_id', 'started_at', 'suite', 'case_id', 'trial_index',
    'requested_model', 'served_model', 'served_model_source', 'host', 'billing_mode', 'judge',
    'commit', 'skill_content_hash', 'transcript', 'tool_calls', 'tokens', 'cost', 'latency_ms',
    'status', 'error', 'verdict', 'missing',
  ],
  properties: {
    schema_version: { const: RUN_RECORD_SCHEMA_VERSION },
    record_id: { type: 'string', minLength: 1 },
    run_id: { type: 'string', minLength: 1 },
    started_at: { type: 'string', format: 'date-time' },
    suite: {
      type: 'object', additionalProperties: false, required: ['name', 'version'],
      properties: { name: { type: 'string', minLength: 1 }, version: nullableStr },
    },
    case_id: { type: 'string', minLength: 1 },
    trial_index: { type: 'integer', minimum: 0 },
    requested_model: { type: 'string', minLength: 1 },
    served_model: { type: ['string', 'null'], minLength: 1 },
    served_model_source: { enum: ['host-output', 'host-session-log', 'provider-response', 'unavailable'] },
    host: { type: 'string', minLength: 1 },
    billing_mode: nullableStr,
    judge: {
      type: 'object', additionalProperties: false, required: ['id', 'kind'],
      properties: { id: { type: 'string', minLength: 1 }, kind: { enum: ['deterministic', 'llm'] } },
    },
    commit: {
      type: 'object', additionalProperties: false, required: ['sha', 'dirty'],
      properties: {
        sha: { type: ['string', 'null'], pattern: '^[0-9a-f]{40}([0-9a-f]{24})?$' },
        dirty: { type: ['boolean', 'null'] },
      },
    },
    skill_content_hash: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
    transcript: {
      type: 'object', additionalProperties: false, required: ['messages', 'response_cached'],
      properties: {
        messages: {
          type: 'array', minItems: 1,
          items: {
            type: 'object', additionalProperties: false, required: ['role', 'content'],
            properties: { role: { enum: ['user', 'assistant'] }, content: { type: 'string' } },
          },
        },
        response_cached: { type: ['boolean', 'null'] },
      },
    },
    tool_calls: {
      type: ['array', 'null'],
      items: {
        type: 'object', additionalProperties: false, required: ['name'],
        properties: { name: { type: 'string' }, status: { type: 'string' }, detail: { type: 'string' } },
      },
    },
    tokens: {
      type: 'object', additionalProperties: false,
      required: ['input', 'output', 'cache_read', 'cache_write', 'total', 'source'],
      properties: {
        input: nullableNum, output: nullableNum, cache_read: nullableNum,
        cache_write: nullableNum, total: nullableNum,
        source: { enum: ['host-reported', 'provider-reported', 'estimated', 'unavailable'] },
      },
    },
    cost: {
      type: 'object', additionalProperties: false, required: ['shadow_usd', 'billed_usd', 'source'],
      properties: {
        shadow_usd: nullableNum, billed_usd: nullableNum,
        source: { enum: ['host-reported', 'provider-reported', 'estimated', 'unavailable'] },
      },
    },
    latency_ms: nullableNum,
    status: { enum: ['completed', 'error'] },
    error: nullableStr,
    verdict: {
      type: 'object', additionalProperties: false, required: ['passed', 'reasoning_quality', 'checks'],
      properties: {
        passed: { type: ['boolean', 'null'] },
        reasoning_quality: { type: ['number', 'null'], minimum: 0, maximum: 1 },
        checks: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false, required: ['kind', 'target', 'passed'],
            properties: { kind: { type: 'string' }, target: { type: 'string' }, passed: { type: 'boolean' } },
          },
        },
      },
    },
    missing: { type: 'object', additionalProperties: { type: 'string', minLength: 1 } },
  },
} as const;

export interface RunRecordValidation {
  valid: boolean;
  errors: string[];
}

function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonNegNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

type Rule = [path: string, test: (v: unknown) => boolean, expected: string];

const str = (v: unknown) => typeof v === 'string' && v.length > 0;
const strOrNull = (v: unknown) => v === null || typeof v === 'string';
const numOrNull = (v: unknown) => v === null || isNonNegNum(v);
const boolOrNull = (v: unknown) => v === null || typeof v === 'boolean';
const oneOf = (...vals: string[]) => (v: unknown) => typeof v === 'string' && vals.includes(v);

const RULES: Rule[] = [
  ['record_id', str, 'non-empty string'],
  ['run_id', str, 'non-empty string'],
  ['started_at', (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v)), 'ISO-8601 date-time'],
  ['suite', isObj, 'object'],
  ['suite.name', str, 'non-empty string'],
  ['suite.version', strOrNull, 'string or null'],
  ['case_id', str, 'non-empty string'],
  ['trial_index', (v) => Number.isInteger(v) && (v as number) >= 0, 'integer >= 0'],
  ['requested_model', str, 'non-empty string'],
  ['served_model', (v) => v === null || str(v), 'non-empty string or null'],
  ['served_model_source', oneOf('host-output', 'host-session-log', 'provider-response', 'unavailable'), 'known source'],
  ['host', str, 'non-empty string'],
  ['billing_mode', strOrNull, 'string or null'],
  ['judge', isObj, 'object'],
  ['judge.id', str, 'non-empty string'],
  ['judge.kind', oneOf('deterministic', 'llm'), "'deterministic' or 'llm'"],
  ['commit', isObj, 'object'],
  ['commit.sha', (v) => v === null || (typeof v === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v)), 'full git sha or null'],
  ['commit.dirty', boolOrNull, 'boolean or null'],
  ['skill_content_hash', (v) => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v), 'sha256:<64 hex>'],
  ['transcript', isObj, 'object'],
  ['transcript.messages', (v) => Array.isArray(v) && v.length > 0 && v.every(
    (m) => isObj(m) && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'
  ), 'non-empty array of {role, content}'],
  ['transcript.response_cached', boolOrNull, 'boolean or null'],
  ['tool_calls', (v) => v === null || (Array.isArray(v) && v.every((c) => isObj(c) && typeof c.name === 'string')), 'array of {name} or null'],
  ['tokens', isObj, 'object'],
  ['tokens.input', numOrNull, 'number >= 0 or null'],
  ['tokens.output', numOrNull, 'number >= 0 or null'],
  ['tokens.cache_read', numOrNull, 'number >= 0 or null'],
  ['tokens.cache_write', numOrNull, 'number >= 0 or null'],
  ['tokens.total', numOrNull, 'number >= 0 or null'],
  ['tokens.source', oneOf('host-reported', 'provider-reported', 'estimated', 'unavailable'), 'known source'],
  ['cost', isObj, 'object'],
  ['cost.shadow_usd', numOrNull, 'number >= 0 or null'],
  ['cost.billed_usd', numOrNull, 'number >= 0 or null'],
  ['cost.source', oneOf('host-reported', 'provider-reported', 'estimated', 'unavailable'), 'known source'],
  ['latency_ms', numOrNull, 'number >= 0 or null'],
  ['status', oneOf('completed', 'error'), "'completed' or 'error'"],
  ['error', strOrNull, 'string or null'],
  ['verdict', isObj, 'object'],
  ['verdict.passed', boolOrNull, 'boolean or null'],
  ['verdict.reasoning_quality', (v) => v === null || (isNonNegNum(v) && (v as number) <= 1), 'number in [0,1] or null'],
  ['verdict.checks', (v) => Array.isArray(v) && v.every(
    (c) => isObj(c) && typeof c.kind === 'string' && typeof c.target === 'string' && typeof c.passed === 'boolean'
  ), 'array of {kind, target, passed}'],
  ['missing', (v) => isObj(v) && Object.values(v).every(str), 'object of non-empty strings'],
];

const TOP_LEVEL_KEYS = new Set(RUN_RECORD_V1_JSON_SCHEMA.required);

/**
 * Validate a parsed run record. Checks types, the schema version, that every
 * null field has a reason (and no reason is left for a filled field), and
 * that no placeholder model id slipped in.
 */
export function validateRunRecord(record: unknown): RunRecordValidation {
  const errors: string[] = [];
  if (!isObj(record)) return { valid: false, errors: ['record is not an object'] };

  if (record.schema_version !== RUN_RECORD_SCHEMA_VERSION) {
    errors.push(`schema_version: expected ${RUN_RECORD_SCHEMA_VERSION}, got ${JSON.stringify(record.schema_version)}`);
  }
  for (const key of Object.keys(record)) {
    if (!TOP_LEVEL_KEYS.has(key as (typeof RUN_RECORD_V1_JSON_SCHEMA.required)[number])) {
      errors.push(`${key}: unknown field`);
    }
  }
  for (const [path, test, expected] of RULES) {
    const value = getPath(record, path);
    if (value === undefined) errors.push(`${path}: missing`);
    else if (!test(value)) errors.push(`${path}: expected ${expected}`);
  }

  const missing = isObj(record.missing) ? record.missing : {};
  for (const path of RUN_RECORD_NULLABLE_FIELDS) {
    const value = getPath(record, path);
    if (value === null && !missing[path]) {
      errors.push(`${path}: null without a reason in missing["${path}"]`);
    }
    if (value !== null && value !== undefined && missing[path]) {
      errors.push(`missing["${path}"]: reason given but the field has a value`);
    }
  }
  for (const key of Object.keys(missing)) {
    if (!(RUN_RECORD_NULLABLE_FIELDS as readonly string[]).includes(key)) {
      errors.push(`missing["${key}"]: not a nullable field`);
    }
  }

  for (const path of ['requested_model', 'served_model']) {
    const value = getPath(record, path);
    if (typeof value === 'string' && PLACEHOLDER_MODEL_IDS.includes(value.trim().toLowerCase())) {
      errors.push(`${path}: "${value}" is a placeholder, not a model id`);
    }
  }
  if (record.served_model === null && record.served_model_source !== 'unavailable') {
    errors.push('served_model_source: must be "unavailable" when served_model is null');
  }
  if (record.status === 'error' && record.error === null) {
    errors.push('error: status is "error" but no error message');
  }
  if (record.status === 'completed' && typeof record.error === 'string') {
    errors.push('error: status is "completed" but an error message is set');
  }

  return { valid: errors.length === 0, errors };
}
