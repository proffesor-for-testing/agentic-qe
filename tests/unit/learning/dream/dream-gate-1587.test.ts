/**
 * #1587: follow-ups to the #1581 dream gate.
 *
 * 1. DreamEngine.getLatestCycleStartMs() ignores rows dated in the future and
 *    values that do not parse, so one bad row cannot switch off the check
 *    against other processes.
 * 2. Quality-gate, milestone and experience triggers use the same gate as
 *    timed dreams: this scheduler, the whole process, and the newest stored
 *    cycle.
 * 3. qe/learning/dream returns { success: false, data: { action, error } }
 *    for every action, not only 'dream'.
 *
 * Fixture: a fresh unified-persistence SQLite file under the OS temp dir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Database as DatabaseType } from 'better-sqlite3';
import { DreamEngine } from '../../../../src/learning/dream/dream-engine';
import { DreamScheduler, resetDreamSchedulerProcessGate } from '../../../../src/learning/dream/dream-scheduler';
import {
  resetUnifiedPersistence,
  initializeUnifiedPersistence,
  getUnifiedPersistence,
} from '../../../../src/kernel/unified-persistence';
import { InMemoryEventBus } from '../../../../src/kernel/event-bus';
import { createEvent } from '../../../../src/shared/events/domain-events';
import { createDreamCycleTool, DreamCycleTool } from '../../../../src/mcp/tools/learning-optimization/dream';
import { registerMissingQETools } from '../../../../src/mcp/qe-tool-bridge';
import { QE_TOOLS } from '../../../../src/mcp/tools/registry';
import type { EventBus } from '../../../../src/kernel/interfaces';

const DIR = path.join(os.tmpdir(), `aqe-dream-1587-${process.pid}`);
const DB_PATH = path.join(DIR, 'memory.db');
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function removeDb(): void {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${DB_PATH}${suffix}`, { force: true });
  }
}

function mockEngine() {
  return {
    dream: vi.fn().mockResolvedValue({
      cycle: { id: 'c1', startTime: new Date(), conceptsProcessed: 0, associationsFound: 0, insightsGenerated: 0, status: 'completed' },
      insights: [],
      activationStats: { totalIterations: 0, peakActivation: 0, nodesActivated: 0 },
      patternsCreated: 0,
    }),
    ensureConceptsLoaded: vi.fn().mockResolvedValue(0),
    applyInsight: vi.fn(),
  } as Record<string, unknown> & { dream: ReturnType<typeof vi.fn> };
}

const experience = (id: string) => ({
  id, agentType: 'a', domain: 'test-generation', taskType: 't', success: true, duration: 1, timestamp: new Date(),
});

const failedGate = () =>
  createEvent('quality-assessment:gate:completed', 'quality-assessment', { passed: false });

/** Let fire-and-forget handlers and their awaits settle. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

// ---------------------------------------------------------------------------
// 1. getLatestCycleStartMs against a real store
// ---------------------------------------------------------------------------

describe('#1587 DreamEngine.getLatestCycleStartMs ignores future and unparseable rows', () => {
  let db: DatabaseType;
  let engine: DreamEngine;

  const insertCycle = (id: string, startTime: string) => {
    db.prepare(
      `INSERT INTO dream_cycles (id, start_time, status) VALUES (?, ?, 'completed')`,
    ).run(id, startTime);
  };

  beforeEach(async () => {
    resetUnifiedPersistence();
    fs.mkdirSync(DIR, { recursive: true });
    removeDb();
    await initializeUnifiedPersistence({ dbPath: DB_PATH });
    db = getUnifiedPersistence().getDatabase();
    engine = new DreamEngine();
    await engine.initialize();
  });

  afterEach(async () => {
    vi.useRealTimers();
    resetDreamSchedulerProcessGate();
    await engine.close();
    resetUnifiedPersistence();
    removeDb();
  });

  it('returns the newest past cycle when another row is dated a year ahead', () => {
    const recent = Date.now() - 30_000;
    insertCycle('future', new Date(Date.now() + YEAR_MS).toISOString());
    insertCycle('recent', new Date(recent).toISOString());

    expect(engine.getLatestCycleStartMs()).toBe(recent);
  });

  it.each(['garbage', 'zzzz-not-a-date', '9999 nonsense', '1 bad'])(
    'skips an unparseable start_time %j',
    (bad) => {
      const recent = Date.now() - 30_000;
      insertCycle('bad', bad);
      insertCycle('recent', new Date(recent).toISOString());

      expect(engine.getLatestCycleStartMs()).toBe(recent);
    },
  );

  it('reads a start_time with a positive zone offset as the instant it names', () => {
    // 30 s ago, written as local time in UTC+05:00. As text it sorts after
    // the UTC "now", so a text comparison would have dropped it.
    const recent = Math.floor((Date.now() - 30_000) / 1000) * 1000;
    const shifted = new Date(recent + 5 * 3600_000).toISOString().slice(0, 19);
    insertCycle('offset', `${shifted}+05:00`);

    expect(engine.getLatestCycleStartMs()).toBe(recent);
  });

  it('reads a start_time with no zone as UTC, whatever the process timezone', () => {
    // SQLite datetime() format: "YYYY-MM-DD HH:MM:SS", no zone.
    const recent = Math.floor((Date.now() - 30_000) / 1000) * 1000;
    insertCycle('sqlite-format', new Date(recent).toISOString().slice(0, 19).replace('T', ' '));

    expect(engine.getLatestCycleStartMs()).toBe(recent);
  });

  it('returns null when every row is in the future or unparseable', () => {
    insertCycle('future', new Date(Date.now() + YEAR_MS).toISOString());
    insertCycle('bad', 'garbage');

    expect(engine.getLatestCycleStartMs()).toBeNull();
  });

  it('a timed dream is skipped: one row a year ahead, one row 30 s ago', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // The timer fires 60 s from now; the recent cycle started 30 s before that.
    insertCycle('future', new Date(Date.now() + YEAR_MS).toISOString());
    insertCycle('recent', new Date(Date.now() + 30_000).toISOString());

    const fake = mockEngine();
    fake.getLatestCycleStartMs = () => engine.getLatestCycleStartMs();
    const scheduler = new DreamScheduler(
      { dreamEngine: fake as never, eventBus: new InMemoryEventBus() as unknown as EventBus },
      {
        autoScheduleIntervalMs: 60_000, minTimeBetweenDreamsMs: 300_000,
        enableExperienceTrigger: false, enableQualityGateFailureTrigger: false,
      },
    );
    await scheduler.initialize();
    scheduler.start();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.dream).not.toHaveBeenCalled();
    } finally {
      await scheduler.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Every automatic trigger uses the shared gate
// ---------------------------------------------------------------------------

describe('#1587 automatic triggers share the timed-dream gate', () => {
  const schedulers: DreamScheduler[] = [];
  let bus: InMemoryEventBus;

  async function makeScheduler(config: Record<string, unknown> = {}) {
    const engine = mockEngine();
    const scheduler = new DreamScheduler(
      { dreamEngine: engine as never, eventBus: bus as unknown as EventBus },
      {
        minTimeBetweenDreamsMs: 300_000,
        enableQualityGateFailureTrigger: true,
        enableExperienceTrigger: true,
        experienceThreshold: 2,
        ...config,
      },
    );
    await scheduler.initialize();
    schedulers.push(scheduler);
    return { scheduler, engine };
  }

  beforeEach(() => {
    resetDreamSchedulerProcessGate();
    bus = new InMemoryEventBus();
  });

  afterEach(async () => {
    for (const s of schedulers.splice(0)) await s.dispose();
    vi.unstubAllEnvs();
    resetDreamSchedulerProcessGate();
  });

  it('two schedulers on one bus: one failed gate starts exactly one dream', async () => {
    const a = await makeScheduler();
    const b = await makeScheduler();

    await bus.publish(failedGate());
    await settle();

    expect(a.engine.dream.mock.calls.length + b.engine.dream.mock.calls.length).toBe(1);
  });

  it('a failed gate is skipped when the store has a cycle from 30 s ago (other process)', async () => {
    const a = await makeScheduler();
    a.engine.getLatestCycleStartMs = vi.fn(() => Date.now() - 30_000);

    await bus.publish(failedGate());
    await settle();

    expect(a.engine.dream).not.toHaveBeenCalled();
  });

  it('a milestone is skipped right after another scheduler in this process dreamed', async () => {
    const a = await makeScheduler({ enableQualityGateFailureTrigger: false, enableDomainMilestoneTrigger: false });
    const b = await makeScheduler({ enableQualityGateFailureTrigger: false, enableDomainMilestoneTrigger: true });

    await a.scheduler.triggerDream(1000);
    await bus.publish(createEvent('coordination:milestone:reached', 'learning-optimization', {}));
    await settle();

    expect(a.engine.dream).toHaveBeenCalledTimes(1);
    expect(b.engine.dream).not.toHaveBeenCalled();
  });

  it('the experience trigger is skipped right after another scheduler in this process dreamed', async () => {
    const a = await makeScheduler({ enableQualityGateFailureTrigger: false });
    const b = await makeScheduler({ enableQualityGateFailureTrigger: false });

    await a.scheduler.triggerDream(1000);
    b.scheduler.recordExperience(experience('e1'));
    b.scheduler.recordExperience(experience('e2'));
    await settle();

    expect(b.engine.dream).not.toHaveBeenCalled();
  });

  it('the experience trigger is skipped when the store has a cycle from 30 s ago', async () => {
    const a = await makeScheduler({ enableQualityGateFailureTrigger: false });
    a.engine.getLatestCycleStartMs = vi.fn(() => Date.now() - 30_000);

    a.scheduler.recordExperience(experience('e1'));
    a.scheduler.recordExperience(experience('e2'));
    await settle();

    expect(a.engine.dream).not.toHaveBeenCalled();
  });

  it('control: with no recent dream anywhere, a failed gate and the experience trigger each dream', async () => {
    const gate = await makeScheduler({ enableExperienceTrigger: false });
    await bus.publish(failedGate());
    await settle();
    expect(gate.engine.dream).toHaveBeenCalledTimes(1);

    resetDreamSchedulerProcessGate();
    const exp = await makeScheduler({ enableQualityGateFailureTrigger: false });
    exp.scheduler.recordExperience(experience('e1'));
    exp.scheduler.recordExperience(experience('e2'));
    await settle();
    expect(exp.engine.dream).toHaveBeenCalledTimes(1);
  });

  it('AQE_DREAM_SCHEDULER_ENABLED=false still blocks gate, milestone and experience triggers', async () => {
    vi.stubEnv('AQE_DREAM_SCHEDULER_ENABLED', 'false');
    const a = await makeScheduler({ enableDomainMilestoneTrigger: true });

    await bus.publish(failedGate());
    await bus.publish(createEvent('coordination:milestone:reached', 'learning-optimization', {}));
    a.scheduler.recordExperience(experience('e1'));
    a.scheduler.recordExperience(experience('e2'));
    await settle();

    expect(a.engine.dream).not.toHaveBeenCalled();
    expect(a.engine.ensureConceptsLoaded).not.toHaveBeenCalled();
  });

  it('AQE_DREAM_EXECUTION=disabled still blocks gate, milestone and experience triggers', async () => {
    vi.stubEnv('AQE_DREAM_EXECUTION', 'disabled');
    const a = await makeScheduler({ enableDomainMilestoneTrigger: true });

    await bus.publish(failedGate());
    await bus.publish(createEvent('coordination:milestone:reached', 'learning-optimization', {}));
    a.scheduler.recordExperience(experience('e1'));
    a.scheduler.recordExperience(experience('e2'));
    await settle();

    expect(a.engine.dream).not.toHaveBeenCalled();
    expect(a.engine.ensureConceptsLoaded).not.toHaveBeenCalled();
  });

  it('AQE_DREAM_EXECUTION=disabled set after start still refuses an event-triggered dream', async () => {
    const a = await makeScheduler();
    vi.stubEnv('AQE_DREAM_EXECUTION', 'disabled');

    await bus.publish(failedGate());
    await settle();

    expect(a.engine.dream).not.toHaveBeenCalled();
    expect(a.engine.ensureConceptsLoaded).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 3. qe/learning/dream error shape for every action (through invoke(), the
//    entry point the MCP bridge calls)
// ---------------------------------------------------------------------------

describe('#1587 qe/learning/dream returns the same error shape for every action', () => {
  function toolWithEngine(engine: Record<string, unknown>) {
    const tool = createDreamCycleTool();
    (tool as unknown as { engine: unknown }).engine = engine;
    return tool;
  }

  const boom = () => vi.fn().mockRejectedValue(new Error('store unavailable'));

  it.each([
    ['history', {}],
    ['status', {}],
    ['insights', {}],
    ['apply', { insightId: 'i-1' }],
  ])('action %s: a rejected engine call gives success false with data.action and data.error', async (action, extra) => {
    const tool = toolWithEngine({
      getDreamHistory: boom(),
      getPendingInsights: boom(),
      applyInsight: boom(),
      isDreaming: () => false,
      getCurrentCycle: () => null,
    });

    const result = await tool.invoke({ action, ...extra } as never, {});

    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({ action, success: false, error: 'store unavailable' });
  });

  it('through the MCP bridge handler: history rejects -> { action: "history", error }', async () => {
    const entries: Array<{ definition: { name: string }; handler: (p: Record<string, unknown>) => Promise<unknown> }> = [];
    registerMissingQETools((e) => entries.push(e as never));
    const entry = entries.find((e) => e.definition.name === 'qe/learning/dream');
    expect(entry).toBeDefined();

    const registered = QE_TOOLS.find((t) => t.name === 'qe/learning/dream') as DreamCycleTool;
    const holder = registered as unknown as { engine: unknown };
    holder.engine = { getDreamHistory: boom(), close: vi.fn().mockResolvedValue(undefined) };
    try {
      const result = (await entry!.handler({ action: 'history' })) as {
        success: boolean; data?: { action?: string; success?: boolean; error?: string };
      };
      expect(result.success).toBe(false);
      expect(result.data).toMatchObject({ action: 'history', success: false, error: 'store unavailable' });
    } finally {
      holder.engine = null;
    }
  });
});
