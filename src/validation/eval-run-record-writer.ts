/**
 * Agentic QE v3 — build and write eval run records (#1549, eval plan A2).
 *
 * Turns an {@link EvalTrialEvent} into a {@link RunRecordV1}, validates it,
 * and appends it as one line to
 * `<root>/<suite>/<served-model>/<commit-sha>.jsonl`. Records are appended
 * as each trial finishes, so a crashed run still leaves its finished trials.
 */

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EvalTrialEvent } from './parallel-eval-runner.js';
import type { SkillPromptBody } from './skill-eval-prompt.js';
import {
  RUN_RECORD_SCHEMA_VERSION,
  validateRunRecord,
  type RunRecordV1,
} from './eval-run-record.js';

/**
 * The grader `ParallelEvalRunner` uses today: keyword/regex checks plus a
 * length/structure heuristic. Change this id when the grader changes (#1552).
 */
export const KEYWORD_GRADER_JUDGE: RunRecordV1['judge'] = {
  id: 'aqe-keyword-grader@1',
  kind: 'deterministic',
};

export interface CommitInfo {
  sha: string | null;
  dirty: boolean | null;
  /** Why sha/dirty is null, when it is. */
  reason?: string;
}

export interface RunRecordContext {
  runId: string;
  /** Provider/host type that runs the trials. */
  host: string;
  billingMode: string | null;
  judge: RunRecordV1['judge'];
  commit: CommitInfo;
}

/** Directory used when a served model is not known. Not a model id. */
export const UNRESOLVED_MODEL_DIR = '_unresolved-model';
/** File stem used when the commit is not known. */
export const NO_COMMIT_FILE = '_no-commit';

/**
 * Make one path segment safe: only `[A-Za-z0-9._-]`, no leading dots, at most
 * 100 chars. Empty, `.` and `..` results become `fallback`.
 */
export function sanitizePathSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 100);
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? fallback : cleaned;
}

/**
 * `<root>/<suite>/<served-model>/<sha>.jsonl`, with each segment sanitized.
 * Throws if the result would leave `root` (defence in depth).
 */
export function runRecordPath(
  root: string,
  suite: string,
  servedModel: string | null,
  commitSha: string | null
): string {
  const base = path.resolve(root);
  const file = path.join(
    base,
    sanitizePathSegment(suite, '_unnamed-suite'),
    servedModel ? sanitizePathSegment(servedModel, UNRESOLVED_MODEL_DIR) : UNRESOLVED_MODEL_DIR,
    `${commitSha ? sanitizePathSegment(commitSha, NO_COMMIT_FILE) : NO_COMMIT_FILE}.jsonl`
  );
  const rel = path.relative(base, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`run record path escapes the results directory: ${file}`);
  }
  return file;
}

/** Current commit and whether tracked files differ from it. */
export function getCommitInfo(cwd: string = process.cwd()): CommitInfo {
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
  let sha: string;
  try {
    sha = git(['rev-parse', 'HEAD']);
  } catch {
    return { sha: null, dirty: null, reason: 'not a git checkout, or git is not available' };
  }
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) {
    return { sha: null, dirty: null, reason: 'git rev-parse HEAD returned an unexpected value' };
  }
  try {
    return { sha, dirty: git(['status', '--porcelain', '--untracked-files=no']).length > 0 };
  } catch {
    return { sha, dirty: null, reason: 'git status failed' };
  }
}

/** `sha256:<hex>` of the skill text sent as `{{skill_body}}`. */
export function hashSkillContent(skillPrompt: SkillPromptBody): string {
  return `sha256:${createHash('sha256').update(skillPrompt.body, 'utf8').digest('hex')}`;
}

/** Build a run record from one trial. Nulls carry their reason in `missing`. */
export function buildRunRecord(event: EvalTrialEvent, ctx: RunRecordContext): RunRecordV1 {
  const missing: Record<string, string> = {};
  const why = <T>(field: string, value: T | null, reason: string | undefined): T | null => {
    if (value === null) missing[field] = reason || 'not reported';
    return value;
  };
  const exec = event.execution;
  const resp = exec?.response;
  const host = resp?.host;
  const noResponse = event.error
    ? 'trial failed before a response'
    : 'executor returned no provider response';

  // Served model: host evidence first, then the provider's own response.
  let servedModel: string | null = null;
  let servedModelSource: RunRecordV1['served_model_source'] = 'unavailable';
  let servedModelReason: string | undefined = noResponse;
  if (host) {
    servedModel = host.servedModel;
    servedModelSource = host.servedModel ? host.servedModelSource : 'unavailable';
    servedModelReason = host.servedModelNote;
  } else if (resp) {
    servedModel = resp.model || null;
    servedModelSource = servedModel ? 'provider-response' : 'unavailable';
    servedModelReason = 'provider response had no model id';
  }

  let tokens: RunRecordV1['tokens'];
  if (host) {
    const note = host.tokensNote;
    tokens = {
      input: why('tokens.input', host.inputTokens, note),
      output: why('tokens.output', host.outputTokens, note),
      cache_read: why('tokens.cache_read', host.cacheReadTokens, note),
      cache_write: why('tokens.cache_write', host.cacheWriteTokens, note),
      total: resp!.usage.totalTokens,
      source: host.tokensSource === 'estimated' ? 'estimated' : 'host-reported',
    };
  } else if (resp) {
    const noCache = 'provider did not report cache tokens';
    tokens = {
      input: resp.usage.promptTokens,
      output: resp.usage.completionTokens,
      cache_read: why('tokens.cache_read', resp.usage.cacheReadTokens ?? null, noCache),
      cache_write: why('tokens.cache_write', resp.usage.cacheCreationTokens ?? null, noCache),
      total: resp.usage.totalTokens,
      source: 'provider-reported',
    };
  } else {
    tokens = {
      input: why('tokens.input', null, noResponse),
      output: why('tokens.output', null, noResponse),
      cache_read: why('tokens.cache_read', null, noResponse),
      cache_write: why('tokens.cache_write', null, noResponse),
      total: why('tokens.total', null, noResponse),
      source: 'unavailable',
    };
  }

  let cost: RunRecordV1['cost'];
  if (host) {
    cost = {
      shadow_usd: why('cost.shadow_usd', host.shadowCostUsd, host.shadowCostNote),
      billed_usd: resp!.cost.totalCost,
      source: 'host-reported',
    };
  } else if (resp) {
    const estimated = (resp.cost.source ?? 'local-estimate') === 'local-estimate';
    cost = {
      shadow_usd: resp.cost.totalCost,
      billed_usd: resp.cost.totalCost,
      source: estimated ? 'estimated' : 'provider-reported',
    };
  } else {
    cost = {
      shadow_usd: why('cost.shadow_usd', null, noResponse),
      billed_usd: why('cost.billed_usd', null, noResponse),
      source: 'unavailable',
    };
  }

  // A direct provider call is given no tools, so "no tool calls" is a fact.
  const toolCalls = host
    ? why('tool_calls', host.toolCalls, host.toolCallsNote)
    : resp
      ? []
      : why('tool_calls', null, noResponse);

  const messages: RunRecordV1['transcript']['messages'] = [{ role: 'user', content: event.prompt }];
  if (exec) messages.push({ role: 'assistant', content: exec.output });

  const notGraded = event.error ? 'trial failed before grading' : 'trial was not graded';

  return {
    schema_version: RUN_RECORD_SCHEMA_VERSION,
    record_id: randomUUID(),
    run_id: ctx.runId,
    started_at: event.startedAt.toISOString(),
    suite: {
      name: event.task.skillName,
      version: why('suite.version', event.task.suiteVersion ?? null, 'eval suite has no version field'),
    },
    case_id: event.task.testCaseId,
    trial_index: event.trialIndex,
    requested_model: event.task.model,
    served_model: why('served_model', servedModel, servedModelReason),
    served_model_source: servedModelSource,
    host: ctx.host,
    billing_mode: why('billing_mode', ctx.billingMode, 'billing mode of the provider is not known'),
    judge: ctx.judge,
    commit: {
      sha: why('commit.sha', ctx.commit.sha, ctx.commit.reason),
      dirty: why('commit.dirty', ctx.commit.dirty, ctx.commit.reason),
    },
    skill_content_hash: hashSkillContent(event.task.skillPrompt),
    transcript: {
      messages,
      response_cached: why('transcript.response_cached', resp ? resp.cached : null, noResponse),
    },
    tool_calls: toolCalls,
    tokens,
    cost,
    latency_ms: exec?.durationMs ?? event.durationMs,
    status: event.error ? 'error' : 'completed',
    error: event.error ?? null,
    verdict: {
      passed: why('verdict.passed', event.verdict ? event.verdict.passed : null, notGraded),
      reasoning_quality: why(
        'verdict.reasoning_quality',
        event.verdict ? event.verdict.reasoningQuality : null,
        notGraded
      ),
      checks: event.verdict?.checks ?? [],
    },
    missing,
  };
}

/**
 * Appends validated run records under `rootDir`. Invalid records are not
 * written; their errors are kept in `failures` for the caller to report.
 */
export class RunRecordWriter {
  /** File path → number of records appended to it. */
  readonly written = new Map<string, number>();
  readonly failures: string[] = [];

  constructor(
    private readonly rootDir: string,
    private readonly ctx: RunRecordContext
  ) {}

  /** Build, validate and append the record for one trial. */
  write(event: EvalTrialEvent): RunRecordV1 | null {
    const label = `${event.task.skillName}/${event.task.testCaseId}#${event.trialIndex}`;
    try {
      const record = buildRunRecord(event, this.ctx);
      const check = validateRunRecord(record);
      if (!check.valid) {
        this.failures.push(`${label}: invalid record: ${check.errors.join('; ')}`);
        return null;
      }
      const file = runRecordPath(this.rootDir, record.suite.name, record.served_model, record.commit.sha);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      this.written.set(file, (this.written.get(file) ?? 0) + 1);
      return record;
    } catch (error) {
      this.failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}

/** Writer for one `aqe eval` invocation: fresh run id, current commit. */
export function createEvalRunRecordWriter(opts: {
  resultsDir: string;
  host: string;
  billingMode: string | null;
  cwd?: string;
}): RunRecordWriter {
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  return new RunRecordWriter(path.resolve(opts.cwd ?? process.cwd(), opts.resultsDir), {
    runId,
    host: opts.host,
    billingMode: opts.billingMode,
    judge: KEYWORD_GRADER_JUDGE,
    commit: getCommitInfo(opts.cwd),
  });
}

/** Human-readable lines: where records went and which failed. */
export function summarizeRunRecords(writer: RunRecordWriter): string[] {
  const lines: string[] = [];
  for (const [file, count] of writer.written) {
    lines.push(`Run records: ${count} → ${path.relative(process.cwd(), file) || file}`);
  }
  if (writer.written.size === 0) lines.push('Run records: none written');
  for (const failure of writer.failures) lines.push(`Run record NOT written: ${failure}`);
  return lines;
}
