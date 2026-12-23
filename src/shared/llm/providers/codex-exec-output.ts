/**
 * Agentic QE v3 — read usage, tool calls and the served model from Codex
 * host output (#1550).
 *
 * Two sources, both produced by the Codex CLI itself:
 *
 * 1. `codex exec --json` stdout: one JSON event per line (`thread.started`,
 *    `turn.started`, `item.completed`, `turn.completed`, `turn.failed`, ...).
 *    Checked against a live codex-cli 0.179.0 run (2026-12-22):
 *    `turn.completed.usage` carries `input_tokens`, `cached_input_tokens`,
 *    `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`.
 *    These events do not name the model.
 * 2. The session log Codex writes for every thread:
 *    `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread_id>.jsonl`
 *    (older logs are compressed to `.jsonl.zst`). Its `turn_context` and
 *    `token_usage_record` lines carry `model`, and `token_count` lines carry
 *    `total_token_usage` including `cache_write_input_tokens`.
 *
 * Anything not found stays null with a note; nothing here is estimated.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import type { HostRunMetadata, HostToolCall, TokenUsage } from '../interfaces';

/** Token counts as Codex reports them (OpenAI semantics: input includes cached). */
export interface CodexUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
}

export interface CodexExecEvents {
  threadId: string | null;
  /** Summed over `turn.completed` events; null when none carried usage. */
  usage: CodexUsage | null;
  toolCalls: HostToolCall[];
  /** Messages from `turn.failed` / `error` events. */
  errors: string[];
  /** Lines that were not valid JSON events (counted, not kept). */
  unparsedLines: number;
}

export interface CodexSessionInfo {
  model: string | null;
  usage: CodexUsage | null;
  /** Path of the session log that was read. */
  path: string;
}

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const addNullable = (a: number | null, b: number | null): number | null =>
  a === null && b === null ? null : (a ?? 0) + (b ?? 0);

function readUsage(raw: unknown): CodexUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const usage: CodexUsage = {
    inputTokens: num(u.input_tokens),
    cachedInputTokens: num(u.cached_input_tokens),
    cacheWriteInputTokens: num(u.cache_write_input_tokens),
    outputTokens: num(u.output_tokens),
  };
  return Object.values(usage).some((v) => v !== null) ? usage : null;
}

function toolCallFromItem(item: Record<string, unknown>): HostToolCall | null {
  const type = typeof item.type === 'string' ? item.type : '';
  const status = typeof item.status === 'string' ? item.status : undefined;
  const call = (name: string, detail?: unknown): HostToolCall => ({
    name,
    ...(status ? { status } : {}),
    ...(typeof detail === 'string' && detail ? { detail: detail.slice(0, 500) } : {}),
  });
  switch (type) {
    case 'command_execution':
      return call('command_execution', item.command);
    case 'mcp_tool_call':
      return call(`mcp:${String(item.server ?? '?')}/${String(item.tool ?? '?')}`);
    case 'web_search':
      return call('web_search', item.query);
    case 'file_change':
      return call('file_change');
    default:
      return null;
  }
}

/** Parse `codex exec --json` stdout. Tolerates non-JSON lines. */
export function parseCodexExecEvents(stdout: string): CodexExecEvents {
  const out: CodexExecEvents = {
    threadId: null,
    usage: null,
    toolCalls: [],
    errors: [],
    unparsedLines: 0,
  };
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
      ev = parsed as Record<string, unknown>;
    } catch {
      out.unparsedLines++;
      continue;
    }
    switch (ev.type) {
      case 'thread.started':
        if (typeof ev.thread_id === 'string') out.threadId = ev.thread_id;
        break;
      case 'turn.completed': {
        const u = readUsage(ev.usage);
        if (u) {
          out.usage = out.usage
            ? {
                inputTokens: addNullable(out.usage.inputTokens, u.inputTokens),
                cachedInputTokens: addNullable(out.usage.cachedInputTokens, u.cachedInputTokens),
                cacheWriteInputTokens: addNullable(out.usage.cacheWriteInputTokens, u.cacheWriteInputTokens),
                outputTokens: addNullable(out.usage.outputTokens, u.outputTokens),
              }
            : u;
        }
        break;
      }
      case 'item.completed': {
        const item = ev.item;
        if (item && typeof item === 'object') {
          const call = toolCallFromItem(item as Record<string, unknown>);
          if (call) out.toolCalls.push(call);
        }
        break;
      }
      case 'turn.failed': {
        const err = ev.error as { message?: unknown } | undefined;
        out.errors.push(typeof err?.message === 'string' ? err.message : 'turn failed');
        break;
      }
      case 'error':
        out.errors.push(typeof ev.message === 'string' ? ev.message : 'error');
        break;
      default:
        break;
    }
  }
  return out;
}

/** Thread ids are UUIDs; anything else is refused (path safety). */
const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function dayDirs(sessionsDir: string, around: Date[]): string[] {
  const dirs = new Set<string>();
  const pad = (n: number) => String(n).padStart(2, '0');
  for (const t of around) {
    for (const offset of [-1, 0, 1]) {
      const d = new Date(t.getTime() + offset * 86_400_000);
      // Codex names day folders by local date; also try UTC near midnight.
      dirs.add(join(sessionsDir, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
      dirs.add(join(sessionsDir, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
    }
  }
  return [...dirs];
}

function readSessionText(path: string): string | null {
  try {
    const buf = readFileSync(path);
    if (!path.endsWith('.zst')) return buf.toString('utf8');
    const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync;
    return zstd ? zstd(buf).toString('utf8') : null;
  } catch {
    return null;
  }
}

/** Extract the model and thread token totals from a session log's text. */
export function parseCodexSessionLog(text: string): { model: string | null; usage: CodexUsage | null } {
  let model: string | null = null;
  let usage: CodexUsage | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('"model"') && !line.includes('token_count')) continue;
    let entry: { type?: unknown; payload?: Record<string, unknown> };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const p = entry.payload;
    if (!p || typeof p !== 'object') continue;
    if ((entry.type === 'turn_context' || entry.type === 'token_usage_record') && typeof p.model === 'string') {
      model = p.model;
    }
    if (entry.type === 'event_msg' && p.type === 'token_count') {
      const info = p.info as { total_token_usage?: unknown } | undefined;
      usage = readUsage(info?.total_token_usage) ?? usage;
    }
  }
  return { model, usage };
}

/**
 * Find and read the session log for `threadId`. Looks only in the day folders
 * around the given times, so the cost stays a few directory listings.
 */
export function readCodexSession(
  threadId: string,
  around: Date[],
  codexHome: string = process.env.CODEX_HOME || join(homedir(), '.codex')
): CodexSessionInfo | null {
  if (!THREAD_ID_RE.test(threadId)) return null;
  const sessionsDir = join(codexHome, 'sessions');
  for (const dir of dayDirs(sessionsDir, around)) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    const name =
      names.find((n) => n.startsWith('rollout-') && n.endsWith(`-${threadId}.jsonl`)) ??
      names.find((n) => n.startsWith('rollout-') && n.endsWith(`-${threadId}.jsonl.zst`));
    if (!name) continue;
    const path = join(dir, name);
    const text = readSessionText(path);
    if (text === null) return { model: null, usage: null, path };
    return { ...parseCodexSessionLog(text), path };
  }
  return null;
}

/** Result of {@link buildCodexResult}. */
export interface CodexResultMetadata {
  usage: TokenUsage;
  /** Served model when known, else the requested `-m` id, else `codex-default`. */
  model: string;
  host: HostRunMetadata;
}

/**
 * Combine `--json` events and the session log into usage + host metadata.
 * Token counts come from the host when it reported them; only when it
 * reported none at all does this fall back to the ~4 chars/token estimate,
 * labelled `tokensSource: 'estimated'`.
 */
export function buildCodexResult(
  events: CodexExecEvents,
  session: CodexSessionInfo | null,
  requestedModel: string | null,
  prompt: string,
  content: string
): CodexResultMetadata {
  const reported = events.usage ?? session?.usage ?? null;
  const cacheWrite =
    reported?.cacheWriteInputTokens ?? session?.usage?.cacheWriteInputTokens ?? null;

  let usage: TokenUsage;
  let tokens: Pick<
    HostRunMetadata,
    'tokensSource' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'tokensNote'
  >;
  if (reported) {
    const missing = [
      reported.inputTokens === null && 'input_tokens',
      reported.outputTokens === null && 'output_tokens',
      reported.cachedInputTokens === null && 'cached_input_tokens',
      cacheWrite === null && 'cache_write_input_tokens',
    ].filter(Boolean);
    usage = {
      promptTokens: reported.inputTokens ?? 0,
      completionTokens: reported.outputTokens ?? 0,
      totalTokens: (reported.inputTokens ?? 0) + (reported.outputTokens ?? 0),
      cacheCreationTokens: cacheWrite ?? 0,
      cacheReadTokens: reported.cachedInputTokens ?? 0,
    };
    tokens = {
      tokensSource: 'host-output',
      inputTokens: reported.inputTokens,
      outputTokens: reported.outputTokens,
      cacheReadTokens: reported.cachedInputTokens,
      cacheWriteTokens: cacheWrite,
      ...(missing.length > 0 ? { tokensNote: `codex did not report: ${missing.join(', ')}` } : {}),
    };
  } else {
    const promptTokens = Math.ceil(prompt.length / 4);
    const completionTokens = Math.ceil(content.length / 4);
    usage = {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    };
    tokens = {
      tokensSource: 'estimated',
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      tokensNote:
        'codex reported no token usage; input/output are a ~4 chars/token estimate, cache counts unknown',
    };
  }

  const servedModel = session?.model ?? null;
  let servedModelNote: string | undefined;
  if (!servedModel) {
    if (!events.threadId) servedModelNote = 'codex --json output had no thread id to find the session log';
    else if (!session) servedModelNote = 'codex session log for this thread was not found';
    else servedModelNote = 'codex session log did not name a model (or could not be read)';
  }

  const host: HostRunMetadata = {
    servedModel,
    servedModelSource: servedModel ? 'host-session-log' : 'unavailable',
    ...(servedModelNote ? { servedModelNote } : {}),
    shadowCostUsd: null,
    shadowCostNote: 'codex reports no cost figure',
    ...tokens,
    toolCalls: events.threadId || events.toolCalls.length > 0 ? events.toolCalls : null,
    ...(events.threadId || events.toolCalls.length > 0
      ? {}
      : { toolCallsNote: 'codex --json output had no events' }),
    ...(events.threadId ? { sessionId: events.threadId } : {}),
  };

  return { usage, model: servedModel ?? requestedModel ?? 'codex-default', host };
}
