/**
 * #1510: pending/settled state derived from matched start/terminal records,
 * and v2 journals written by the real store + recorder read back through
 * session-resume.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { summarizeInvocations } from '../../../src/mcp/services/session-invocations';
import { SessionStore, type SessionEntry } from '../../../src/mcp/services/session-store';
import { SessionInvocationRecorder } from '../../../src/mcp/services/session-durability-middleware';
import { resumeSession } from '../../../src/mcp/services/session-resume';

let seq = 0;
function rec(overrides: Partial<SessionEntry>): SessionEntry {
  return {
    uuid: randomUUID(), parentUuid: null, timestamp: ++seq, type: 'tool_call',
    toolName: 'tool', state: 'running', schemaVersion: 2, ...overrides,
  };
}
const start = (id: string, toolName = 'tool') => rec({ type: 'tool_call', invocationId: id, toolName });
const done = (id: string, disposition: SessionEntry['disposition'] = 'completed', toolName = 'tool') =>
  rec({ type: disposition === 'error' ? 'error' : 'tool_result', invocationId: id, disposition, toolName, state: 'idle' });
const gap = () => rec({ type: 'state_change', schemaVersion: undefined, result: { journalGap: { droppedEntries: 3, reason: 'x' } } });

describe('summarizeInvocations', () => {
  it('pairs overlapping calls by ID regardless of settle order', () => {
    const summary = summarizeInvocations([start('a'), start('b'), done('b', 'cache-served'), done('a', 'failed')]);

    expect(summary.state).toBe('idle');
    expect(summary.pending).toEqual([]);
    expect(summary.counts).toEqual({ completed: 0, 'cache-served': 1, failed: 1, error: 0 });
    expect(summary.settled.map(r => [r.invocationId, r.startPosition, r.terminalPosition, r.disposition]))
      .toEqual([['b', 1, 2, 'cache-served'], ['a', 0, 3, 'failed']]);
    expect(summary.diagnostics).toEqual([]);
  });

  it('keeps a call pending until its own terminal arrives', () => {
    const summary = summarizeInvocations([start('a'), start('b'), done('b')]);

    expect(summary.state).toBe('running');
    expect(summary.pending.map(r => r.invocationId)).toEqual(['a']);
  });

  it('reports an unsettled start as unknown when the journal tail is incomplete', () => {
    const summary = summarizeInvocations([start('a')], { complete: false });

    expect(summary.state).toBe('unknown');
    expect(summary.unknown.map(r => r.invocationId)).toEqual(['a']);
    expect(summary.pending).toEqual([]);
  });

  it('reports a start followed by a gap marker as unknown, a start after it as pending', () => {
    const summary = summarizeInvocations([start('a'), gap(), start('b')]);

    expect(summary.unknown.map(r => r.invocationId)).toEqual(['a']);
    expect(summary.pending.map(r => r.invocationId)).toEqual(['b']);
    expect(summary.state).toBe('unknown');
  });

  it('keeps duplicate, unpaired and contradictory terminals diagnostic', () => {
    const summary = summarizeInvocations([
      start('a'), done('a'), done('a', 'error'),
      gap(), done('lost'),
      start('c', 'tool_c'), done('c', 'completed', 'other_tool'),
      start('a'),
    ]);

    expect(summary.diagnostics).toEqual([
      { kind: 'duplicate-terminal', position: 2, invocationId: 'a' },
      { kind: 'unpaired-terminal', position: 4, invocationId: 'lost', afterGap: true },
      { kind: 'contradictory-terminal', position: 6, invocationId: 'c' },
      { kind: 'duplicate-start', position: 7, invocationId: 'a' },
    ]);
    expect(summary.counts.completed).toBe(1);
    expect(summary.counts.error).toBe(0);
    // The contradictory terminal did not settle c.
    expect(summary.pending.map(r => r.invocationId)).toEqual(['c']);
  });

  it('counts legacy records as uncorrelated history and flags a v2 record without an ID', () => {
    const legacy = (type: SessionEntry['type']) => rec({ type, schemaVersion: undefined, invocationId: undefined });
    const summary = summarizeInvocations([
      legacy('tool_call'), legacy('tool_result'), legacy('tool_call'), legacy('error'),
      rec({ type: 'tool_call', invocationId: undefined }),
    ]);

    expect(summary.legacyUncorrelated).toBe(4);
    expect(summary.diagnostics).toEqual([{ kind: 'malformed', position: 4 }]);
    expect(summary.state).toBe('idle');
  });
});

describe('v2 journal through SessionStore and session-resume', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-invocations-')));
    // The store skips disk writes in database-free mode; the recorder honours the kill switch.
    vi.stubEnv('AQE_MEMORY_BACKEND', undefined);
    vi.stubEnv('AQE_SESSION_DURABILITY', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function journal(write: (recorder: SessionInvocationRecorder) => void): string {
    const store = new SessionStore(dir);
    store.startSession();
    write(new SessionInvocationRecorder(store));
    store.close();
    return store.getFilePath()!;
  }
  const ctx = (invocationId: string) => ({ toolName: 'pipeline_validate', params: {}, timestamp: 5, metadata: {}, invocationId });

  it('reads back a valid v2 transcript with every call settled', () => {
    const a = randomUUID();
    const b = randomUUID();
    const file = journal(recorder => {
      recorder.begin(ctx(a));
      recorder.begin(ctx(b));
      recorder.settle(b, { disposition: 'cache-served', result: { success: true } });
      recorder.settle(a, { disposition: 'error', error: new Error('x') });
    });

    const result = resumeSession(file, { sessionRoot: dir, allowLegacyUnverified: true });

    expect(result.disposition).toBe('LEGACY_UNVERIFIED');
    expect(result.canResume).toBe(true);
    expect(result.invocations.state).toBe('idle');
    expect(result.invocations.counts).toMatchObject({ 'cache-served': 1, error: 1 });
    expect(result.lastState).toBe('requires_action');
  });

  it('reports an interrupted run as pending, and as unknown when the tail is torn', () => {
    const a = randomUUID();
    const file = journal(recorder => {
      recorder.begin(ctx(a));
      recorder.begin(ctx(randomUUID()));
      recorder.settle(a, { disposition: 'completed' });
    });
    const interrupted = resumeSession(file, { sessionRoot: dir });
    expect(interrupted.invocations.pending).toHaveLength(1);
    expect(interrupted.lastState).toBe('running');

    fs.appendFileSync(file, '{"torn":');
    const torn = resumeSession(file, { sessionRoot: dir });
    expect(torn.invocations.unknown).toHaveLength(1);
    expect(torn.invocations.state).toBe('unknown');
  });

  it('fails closed on an unknown future record version or an invalid disposition', () => {
    const base = { uuid: randomUUID(), parentUuid: null, timestamp: 1, type: 'tool_result', state: 'idle', invocationId: randomUUID() };
    for (const bad of [{ ...base, schemaVersion: 3 }, { ...base, schemaVersion: 2, disposition: 'maybe' },
      { ...base, type: 'tool_call', schemaVersion: 2, disposition: 'completed' }, { ...base, schemaVersion: undefined }]) {
      const file = path.join(dir, `${randomUUID()}.jsonl`);
      fs.writeFileSync(file, JSON.stringify(bad) + '\n');
      expect(resumeSession(file, { sessionRoot: dir }).disposition).toBe('INVALID');
    }
  });
});
