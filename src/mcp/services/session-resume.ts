/** Bounded, fail-closed recovery for legacy JSONL session transcripts. */
import * as fs from 'fs';
import * as path from 'path';
import { SESSION_ENTRY_SCHEMA_VERSION, type SessionEntry, type SessionMetadata } from './session-store';
import { summarizeInvocations, type InvocationSummary } from './session-invocations';

export type SessionRecoveryDisposition =
  | 'MISSING' | 'EMPTY' | 'LEGACY_UNVERIFIED' | 'INVALID' | 'UNTRUSTED' | 'RESOURCE_LIMIT';

export interface SessionResumeOptions {
  /** Canonical directory that must contain the session file. */
  sessionRoot: string;
  /** Explicit compatibility opt-in; legacy JSONL has no commit proof. */
  allowLegacyUnverified?: boolean;
  maxFileBytes?: number;
  maxRecordBytes?: number;
  maxRecords?: number;
}

export interface SessionResumeResult {
  metadata: SessionMetadata;
  recentEntries: SessionEntry[];
  lastState: 'idle' | 'running' | 'requires_action';
  canResume: boolean;
  disposition: SessionRecoveryDisposition;
  diagnostics: string[];
  /** Pending/settled calls derived from matched start/terminal records (#1510). */
  invocations: InvocationSummary;
}

const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_RECORD_BYTES = 1024 * 1024;
const DEFAULT_MAX_RECORDS = 100_000;
const RECENT_ENTRY_LIMIT = 256;
const ENTRY_TYPES = new Set(['tool_call', 'tool_result', 'state_change', 'error']);
const ENTRY_STATES = new Set(['idle', 'running', 'requires_action']);
const ENTRY_KEYS = new Set([
  'uuid', 'parentUuid', 'timestamp', 'type', 'toolName', 'params', 'result', 'state', 'tokenEstimate',
  'schemaVersion', 'invocationId', 'disposition',
]);
const DISPOSITIONS = new Set(['completed', 'cache-served', 'failed', 'error']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function emptyResult(filePath: string, disposition: SessionRecoveryDisposition, diagnostics: string[] = []): SessionResumeResult {
  return {
    metadata: {
      sessionId: path.basename(filePath, '.jsonl'), createdAt: 0, lastActivityAt: 0,
      entryCount: 0, state: 'idle',
    },
    recentEntries: [], lastState: 'idle', canResume: false, disposition, diagnostics,
    invocations: summarizeInvocations([]),
  };
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function isValidEntry(value: unknown): value is SessionEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (Object.keys(entry).some(key => !ENTRY_KEYS.has(key))) return false;
  const params = entry.params;
  return typeof entry.uuid === 'string' && UUID_PATTERN.test(entry.uuid)
    && (entry.parentUuid === null
      || (typeof entry.parentUuid === 'string' && UUID_PATTERN.test(entry.parentUuid)))
    && typeof entry.timestamp === 'number' && Number.isSafeInteger(entry.timestamp) && entry.timestamp >= 0
    && typeof entry.type === 'string' && ENTRY_TYPES.has(entry.type)
    && typeof entry.state === 'string' && ENTRY_STATES.has(entry.state)
    && (entry.toolName === undefined || (typeof entry.toolName === 'string' && entry.toolName.length > 0))
    && (params === undefined || (
      typeof params === 'object' && params !== null && !Array.isArray(params)
    ))
    && (entry.tokenEstimate === undefined || (
      typeof entry.tokenEstimate === 'number'
      && Number.isSafeInteger(entry.tokenEstimate)
      && entry.tokenEstimate >= 0
    ))
    && hasValidInvocationFields(entry);
}

/**
 * Version 2 fields (#1510). Legacy records carry none of them. A record from a
 * newer, unknown version fails closed rather than being misread.
 */
function hasValidInvocationFields(entry: Record<string, unknown>): boolean {
  const { schemaVersion, invocationId, disposition } = entry;
  if (schemaVersion === undefined) return invocationId === undefined && disposition === undefined;
  if (typeof schemaVersion !== 'number' || !Number.isSafeInteger(schemaVersion)
    || schemaVersion < 2 || schemaVersion > SESSION_ENTRY_SCHEMA_VERSION) return false;
  if (invocationId !== undefined && (typeof invocationId !== 'string' || !UUID_PATTERN.test(invocationId))) return false;
  if (disposition === undefined) return true;
  return typeof disposition === 'string' && DISPOSITIONS.has(disposition)
    && (entry.type === 'tool_result' || entry.type === 'error');
}

/** Entries a session-store gap marker stands for (#910), or 0 for an ordinary entry. */
function gapSize(entry: SessionEntry): number {
  if (entry.type !== 'state_change' || !entry.result || typeof entry.result !== 'object') return 0;
  const gap = (entry.result as { journalGap?: { droppedEntries?: unknown } }).journalGap;
  const dropped = gap?.droppedEntries;
  return typeof dropped === 'number' && Number.isSafeInteger(dropped) && dropped > 0 ? dropped : 0;
}

function resolveLimit(value: number | undefined, defaultValue: number): number | undefined {
  const limit = value ?? defaultValue;
  return Number.isSafeInteger(limit) && limit > 0 && limit <= defaultValue ? limit : undefined;
}

function sameFile(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function validateOpenedPath(
  fd: number,
  candidate: string,
  root: string,
  openedStat: fs.Stats,
): string | undefined {
  try {
    const canonicalTarget = fs.realpathSync(candidate);
    const currentStat = fs.lstatSync(candidate);
    if (!isWithin(root, canonicalTarget) || currentStat.isSymbolicLink() || !sameFile(openedStat, currentStat)) {
      return 'session path changed or escaped the configured root';
    }

    // Linux exposes the descriptor target directly. This closes intermediate
    // component substitution without relying only on the current pathname.
    if (process.platform === 'linux') {
      const descriptorTarget = fs.realpathSync(`/proc/self/fd/${fd}`);
      if (!isWithin(root, descriptorTarget)) return 'opened session descriptor escapes the configured root';
    }
  } catch {
    return 'opened session path cannot be verified';
  }
  return undefined;
}

function readExactly(fd: number, fileSize: number): Buffer {
  const buffer = Buffer.alloc(fileSize);
  let offset = 0;
  while (offset < fileSize) {
    const count = fs.readSync(fd, buffer, offset, fileSize - offset, offset);
    if (count === 0) throw new Error('unexpected EOF while reading session transcript');
    offset += count;
  }
  return buffer;
}

/**
 * Inspect a legacy transcript through one no-follow descriptor. Automatic
 * resume requires an explicit opt-in because this format has no commit marker.
 */
export function resumeSession(filePath: string, options: SessionResumeOptions): SessionResumeResult {
  if (!options || typeof options.sessionRoot !== 'string' || options.sessionRoot.trim().length === 0) {
    return emptyResult(filePath, 'UNTRUSTED', ['a non-empty session root is required']);
  }
  const maxFileBytes = resolveLimit(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  const maxRecordBytes = resolveLimit(options.maxRecordBytes, DEFAULT_MAX_RECORD_BYTES);
  const maxRecords = resolveLimit(options.maxRecords, DEFAULT_MAX_RECORDS);
  if (maxFileBytes === undefined || maxRecordBytes === undefined || maxRecords === undefined) {
    return emptyResult(filePath, 'RESOURCE_LIMIT', ['recovery limits must be finite positive integers within hard ceilings']);
  }
  const candidate = path.resolve(filePath);

  let root: string;
  let parent: string;
  try {
    root = fs.realpathSync(options.sessionRoot);
    parent = fs.realpathSync(path.dirname(candidate));
    if (!fs.statSync(root).isDirectory()) throw new Error('session root is not a directory');
  } catch {
    return emptyResult(filePath, 'UNTRUSTED', ['session root or parent cannot be resolved']);
  }
  if (!isWithin(root, parent)) {
    return emptyResult(filePath, 'UNTRUSTED', ['session path escapes the configured root']);
  }

  let linkStat: fs.Stats;
  try {
    linkStat = fs.lstatSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return emptyResult(filePath, code === 'ENOENT' ? 'MISSING' : 'UNTRUSTED', [`lstat failed: ${code ?? 'UNKNOWN'}`]);
  }
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    return emptyResult(filePath, 'UNTRUSTED', ['session path is not a regular, non-symlink file']);
  }

  let fd: number | undefined;
  try {
    fd = fs.openSync(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!sameFile(linkStat, stat)) {
      return emptyResult(filePath, 'UNTRUSTED', ['session path changed before secure open']);
    }
    if (!stat.isFile() || stat.nlink !== 1) {
      return emptyResult(filePath, 'UNTRUSTED', ['opened session is not an exclusive regular file']);
    }
    if (stat.size === 0) return emptyResult(filePath, 'EMPTY');
    if (stat.size > maxFileBytes) {
      return emptyResult(filePath, 'RESOURCE_LIMIT', [`file exceeds ${maxFileBytes} bytes`]);
    }
    const pathError = validateOpenedPath(fd, candidate, root, stat);
    if (pathError) return emptyResult(filePath, 'UNTRUSTED', [pathError]);

    const bytes = readExactly(fd, stat.size);
    const finalStat = fs.fstatSync(fd);
    const finalPathError = validateOpenedPath(fd, candidate, root, finalStat);
    if (finalPathError || !sameFile(stat, finalStat) || stat.size !== finalStat.size
      || stat.mtimeMs !== finalStat.mtimeMs || stat.ctimeMs !== finalStat.ctimeMs) {
      return emptyResult(filePath, 'UNTRUSTED', [finalPathError ?? 'session changed while it was being inspected']);
    }
    const hasTornTail = bytes[bytes.length - 1] !== 0x0a;
    let committedBytes = bytes;
    if (hasTornTail) {
      const finalLineBreak = bytes.lastIndexOf(0x0a);
      const tornTailStart = finalLineBreak + 1;
      const tornTailBytes = bytes.length - tornTailStart;
      if (tornTailBytes > maxRecordBytes) {
        return emptyResult(filePath, 'RESOURCE_LIMIT', [`record exceeds ${maxRecordBytes} bytes`]);
      }
      committedBytes = bytes.subarray(0, tornTailStart);
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(committedBytes);
    } catch {
      return emptyResult(filePath, 'INVALID', ['transcript is not valid UTF-8']);
    }
    const lines = text.split('\n');
    const entries: SessionEntry[] = [];
    const seen = new Set<string>();
    let previous: SessionEntry | undefined;
    let droppedInGaps = 0;

    for (const rawLine of lines) {
      if (!rawLine.trim()) continue;
      if (Buffer.byteLength(rawLine, 'utf8') > maxRecordBytes) {
        return emptyResult(filePath, 'RESOURCE_LIMIT', [`record exceeds ${maxRecordBytes} bytes`]);
      }
      if (entries.length >= maxRecords) {
        return emptyResult(filePath, 'RESOURCE_LIMIT', [`record count exceeds ${maxRecords}`]);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        return emptyResult(filePath, 'INVALID', ['corrupt JSON occurs before the final torn record']);
      }
      if (!isValidEntry(parsed)) return emptyResult(filePath, 'INVALID', ['entry fails the session schema']);
      if (seen.has(parsed.uuid)) return emptyResult(filePath, 'INVALID', ['duplicate entry UUID']);
      if (previous) {
        if (parsed.parentUuid !== previous.uuid) return emptyResult(filePath, 'INVALID', ['broken parentUuid lineage']);
        if (parsed.timestamp < previous.timestamp) return emptyResult(filePath, 'INVALID', ['timestamps are not monotonic']);
      } else if (parsed.parentUuid !== null) {
        return emptyResult(filePath, 'INVALID', ['first entry has a forged parentUuid']);
      }
      seen.add(parsed.uuid);
      droppedInGaps += gapSize(parsed);
      entries.push(parsed);
      previous = parsed;
    }

    if (entries.length === 0) {
      return emptyResult(filePath, hasTornTail ? 'INVALID' : 'EMPTY', hasTornTail ? ['only record is torn'] : []);
    }
    const lastEntry = entries[entries.length - 1];
    const diagnostics = [
      'legacy JSONL has no durable commit marker',
      ...(hasTornTail ? ['discarded an incomplete final record'] : []),
      ...(droppedInGaps > 0 ? [`journal gap: ${droppedInGaps} entries dropped while the disk was failing`] : []),
    ];
    return {
      metadata: {
        sessionId: path.basename(filePath, '.jsonl'), createdAt: entries[0].timestamp,
        lastActivityAt: lastEntry.timestamp, entryCount: entries.length, state: lastEntry.state,
      },
      recentEntries: entries.slice(-RECENT_ENTRY_LIMIT), lastState: lastEntry.state,
      canResume: options.allowLegacyUnverified === true,
      disposition: 'LEGACY_UNVERIFIED', diagnostics,
      // A discarded torn tail may have been a terminal record.
      invocations: summarizeInvocations(entries, { complete: !hasTornTail }),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return emptyResult(filePath, 'UNTRUSTED', [`secure open/read failed: ${code ?? 'UNKNOWN'}`]);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
