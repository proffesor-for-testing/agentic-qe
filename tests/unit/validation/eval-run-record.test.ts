/**
 * #1549 — eval run record v1: schema version, validation, and the rule that
 * every null field carries a reason (no placeholders).
 */

import { describe, it, expect } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  RUN_RECORD_SCHEMA_VERSION,
  RUN_RECORD_V1_JSON_SCHEMA,
  validateRunRecord,
  type RunRecordV1,
} from '../../../src/validation/eval-run-record';

function validRecord(): RunRecordV1 {
  return {
    schema_version: 1,
    record_id: 'b8d0c9a6-1f7e-4a53-9f63-2f2c0c3a9d11',
    run_id: 'run-1',
    started_at: '2026-12-21T10:00:00.000Z',
    suite: { name: 'accessibility-testing', version: '1.0.0' },
    case_id: 'tc001',
    trial_index: 0,
    requested_model: 'sonnet',
    served_model: 'claude-sonnet-5-5',
    served_model_source: 'host-output',
    host: 'claude-code',
    billing_mode: 'subscription',
    judge: { id: 'aqe-keyword-grader@1', kind: 'deterministic' },
    commit: { sha: 'a'.repeat(40), dirty: false },
    skill_content_hash: `sha256:${'0'.repeat(64)}`,
    transcript: {
      messages: [
        { role: 'user', content: 'prompt' },
        { role: 'assistant', content: 'answer' },
      ],
      response_cached: false,
    },
    tool_calls: null,
    tokens: { input: 3, output: 812, cache_read: 640, cache_write: 5120, total: 815, source: 'host-reported' },
    cost: { shadow_usd: 0.042, billed_usd: 0, source: 'host-reported' },
    latency_ms: 8123,
    status: 'completed',
    error: null,
    verdict: {
      passed: true,
      reasoning_quality: 0.8,
      checks: [{ kind: 'must_contain', target: 'WCAG', passed: true }],
    },
    missing: { tool_calls: 'claude -p --output-format json does not list tool calls' },
  };
}

describe('validateRunRecord', () => {
  it('should_acceptAFullyPopulatedRecord', () => {
    expect(validateRunRecord(validRecord())).toEqual({ valid: true, errors: [] });
  });

  it('should_rejectAnotherSchemaVersion', () => {
    const r = { ...validRecord(), schema_version: 2 };

    expect(validateRunRecord(r).errors).toContain('schema_version: expected 1, got 2');
  });

  it('should_rejectANullFieldWithoutAReason', () => {
    const r = validRecord();
    r.cost.shadow_usd = null;

    expect(validateRunRecord(r).errors).toContain('cost.shadow_usd: null without a reason in missing["cost.shadow_usd"]');
  });

  it('should_rejectAReasonForAFieldThatHasAValue', () => {
    const r = validRecord();
    r.missing['served_model'] = 'stale reason';

    expect(validateRunRecord(r).errors).toContain('missing["served_model"]: reason given but the field has a value');
  });

  it.each(['unknown', 'codex-default', 'default', ''])('should_rejectPlaceholderServedModel_%s', (placeholder) => {
    const r = { ...validRecord(), served_model: placeholder };

    expect(validateRunRecord(r).valid).toBe(false);
  });

  it('should_requireUnavailableSource_when_servedModelIsNull', () => {
    const r = { ...validRecord(), served_model: null, missing: { ...validRecord().missing, served_model: 'not reported' } };

    expect(validateRunRecord(r).errors).toContain('served_model_source: must be "unavailable" when served_model is null');
  });

  it('should_requireAnErrorMessage_when_statusIsError', () => {
    const r = { ...validRecord(), status: 'error' as const };

    expect(validateRunRecord(r).errors).toContain('error: status is "error" but no error message');
  });

  it('should_rejectUnknownTopLevelFields', () => {
    const r = { ...validRecord(), extra: 1 };

    expect(validateRunRecord(r).errors).toContain('extra: unknown field');
  });

  it('should_rejectMissingRequiredFields', () => {
    const { transcript: _t, ...rest } = validRecord();

    expect(validateRunRecord(rest).errors).toContain('transcript: missing');
  });

  it('should_rejectAMalformedContentHash', () => {
    const r = { ...validRecord(), skill_content_hash: 'md5:abc' };

    expect(validateRunRecord(r).errors).toContain('skill_content_hash: expected sha256:<64 hex>');
  });

  it('should_rejectNonObjects', () => {
    expect(validateRunRecord('{}').valid).toBe(false);
  });
});

describe('RUN_RECORD_V1_JSON_SCHEMA', () => {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  const validate = ajv.compile(RUN_RECORD_V1_JSON_SCHEMA as unknown as object);

  it('should_pinTheSchemaVersion', () => {
    expect(RUN_RECORD_V1_JSON_SCHEMA.properties.schema_version.const).toBe(RUN_RECORD_SCHEMA_VERSION);
  });

  it('should_acceptTheSameValidRecord', () => {
    expect(validate(validRecord())).toBe(true);
  });

  it('should_rejectWhatTheValidatorRejectsStructurally', () => {
    const bad = { ...validRecord(), trial_index: -1, tokens: { ...validRecord().tokens, source: 'guessed' } };

    expect(validate(bad)).toBe(false);
    expect(validateRunRecord(bad).valid).toBe(false);
  });
});
