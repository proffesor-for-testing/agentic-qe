/**
 * #1581: operator switches that keep dream cycles from running.
 *
 * - AQE_DREAM_SCHEDULER_ENABLED=false stops automatic dreams only.
 * - AQE_DREAM_EXECUTION=disabled refuses every dream, explicit ones included.
 * - AQE_DREAM_SCHEDULE_INTERVAL_MS / AQE_DREAM_EXPERIENCE_THRESHOLD /
 *   AQE_DREAM_ON_QUALITY_FAILURE override the scheduler config, with
 *   validation.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DreamExecutionDisabledError,
  assertDreamExecutionAllowed,
  isAutomaticDreamingEnabled,
  isDreamExecutionDisabled,
  hookDreamReason,
  resetDreamPolicyWarnings,
  resolveDreamSchedulerEnvOverrides,
} from '../../../../src/learning/dream/dream-policy';
import { DreamScheduler, resetDreamSchedulerProcessGate } from '../../../../src/learning/dream/dream-scheduler';
import { DreamEngine } from '../../../../src/learning/dream/dream-engine';
import { SpeculativeDreamer, BUILT_IN_STRATEGIES } from '../../../../src/learning/dream/speculative-dreamer';
import type { EventBus } from '../../../../src/kernel/interfaces';

const OFF_SPELLINGS = ['false', '0', 'off', 'no', 'none', 'disable', 'disabled', ' FALSE ', 'Disabled'];
const ON_SPELLINGS = ['true', '1', 'on', 'yes', 'enable', 'enabled', ' TRUE '];

describe('#1581 dream policy: env parsing', () => {
  it.each(OFF_SPELLINGS)('AQE_DREAM_EXECUTION=%j disables dreams', (value) => {
    expect(isDreamExecutionDisabled({ AQE_DREAM_EXECUTION: value })).toBe(true);
  });

  it.each([...ON_SPELLINGS, '', '   '])('AQE_DREAM_EXECUTION=%j allows dreams', (value) => {
    expect(isDreamExecutionDisabled({ AQE_DREAM_EXECUTION: value })).toBe(false);
  });

  it('allows dreams when AQE_DREAM_EXECUTION is unset', () => {
    expect(isDreamExecutionDisabled({})).toBe(false);
    expect(() => assertDreamExecutionAllowed({})).not.toThrow();
  });

  it('treats an unreadable AQE_DREAM_EXECUTION as disabled and names the value', () => {
    const env = { AQE_DREAM_EXECUTION: 'disbled' };
    expect(isDreamExecutionDisabled(env)).toBe(true);
    expect(() => assertDreamExecutionAllowed(env)).toThrow(/operator policy \(AQE_DREAM_EXECUTION="disbled"\)/);
  });

  it('refuses with a typed error carrying a stable code', () => {
    let caught: unknown;
    try {
      assertDreamExecutionAllowed({ AQE_DREAM_EXECUTION: 'disabled' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DreamExecutionDisabledError);
    expect((caught as DreamExecutionDisabledError).code).toBe('DREAM_EXECUTION_DISABLED');
    expect((caught as Error).message).toContain('disabled by operator policy');
    expect((caught as Error).message).toContain('nothing was written');
  });

  it.each(OFF_SPELLINGS)('AQE_DREAM_SCHEDULER_ENABLED=%j turns automatic dreams off', (value) => {
    expect(isAutomaticDreamingEnabled({ AQE_DREAM_SCHEDULER_ENABLED: value })).toBe(false);
  });

  it.each([...ON_SPELLINGS, '', '   '])('AQE_DREAM_SCHEDULER_ENABLED=%j keeps automatic dreams on', (value) => {
    expect(isAutomaticDreamingEnabled({ AQE_DREAM_SCHEDULER_ENABLED: value })).toBe(true);
  });

  it.each(['fasle', 'maybe', 'of'])('an unreadable AQE_DREAM_SCHEDULER_ENABLED=%j turns automatic dreams off', (value) => {
    expect(isAutomaticDreamingEnabled({ AQE_DREAM_SCHEDULER_ENABLED: value })).toBe(false);
    // explicit dreams are not affected
    expect(isDreamExecutionDisabled({ AQE_DREAM_SCHEDULER_ENABLED: value })).toBe(false);
  });

  it('hookDreamReason reports where dreams run, or that policy turned them off', () => {
    expect(hookDreamReason({})).toBe('deferred-to-kernel');
    expect(hookDreamReason({ AQE_DREAM_SCHEDULER_ENABLED: 'false' })).toBe('disabled-by-policy');
    expect(hookDreamReason({ AQE_DREAM_EXECUTION: 'disabled' })).toBe('disabled-by-policy');
  });

  it('AQE_DREAM_SCHEDULER_ENABLED=false alone still allows explicit dreams', () => {
    expect(isDreamExecutionDisabled({ AQE_DREAM_SCHEDULER_ENABLED: 'false' })).toBe(false);
  });

  it('AQE_DREAM_EXECUTION=disabled also turns automatic dreams off', () => {
    expect(isAutomaticDreamingEnabled({ AQE_DREAM_EXECUTION: 'disabled', AQE_DREAM_SCHEDULER_ENABLED: 'true' }))
      .toBe(false);
  });

  describe('invalid switch values are reported once per process, on stderr', () => {
    let stderr: ReturnType<typeof vi.spyOn>;
    let stdout: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      resetDreamPolicyWarnings();
      stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      stdout = vi.spyOn(process.stdout, 'write');
    });
    afterEach(() => {
      stderr.mockRestore();
      stdout.mockRestore();
      resetDreamPolicyWarnings();
    });

    it('AQE_DREAM_SCHEDULER_ENABLED typo: first reader warns (hook path), later readers stay quiet', () => {
      const env = { AQE_DREAM_SCHEDULER_ENABLED: 'fasle' };
      expect(hookDreamReason(env)).toBe('disabled-by-policy');
      expect(isAutomaticDreamingEnabled(env)).toBe(false);
      expect(isAutomaticDreamingEnabled(env)).toBe(false);
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0][0]))
        .toMatch(/^\[aqe\] Invalid AQE_DREAM_SCHEDULER_ENABLED="fasle".*Automatic dreams are off until this is fixed\.\n$/);
      expect(stdout).not.toHaveBeenCalled();
    });

    it('AQE_DREAM_EXECUTION typo: warns once even though dreams are refused', () => {
      const env = { AQE_DREAM_EXECUTION: 'disbled' };
      expect(isDreamExecutionDisabled(env)).toBe(true);
      expect(() => assertDreamExecutionAllowed(env)).toThrow(DreamExecutionDisabledError);
      expect(isAutomaticDreamingEnabled(env)).toBe(false);
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0][0]))
        .toMatch(/^\[aqe\] Invalid AQE_DREAM_EXECUTION="disbled".*Dreams are refused until this is fixed\.\n$/);
      expect(stdout).not.toHaveBeenCalled();
    });

    it('a different invalid value is reported too; valid and unset values are silent', () => {
      isAutomaticDreamingEnabled({ AQE_DREAM_SCHEDULER_ENABLED: 'fasle' });
      isAutomaticDreamingEnabled({ AQE_DREAM_SCHEDULER_ENABLED: 'maybe' });
      isAutomaticDreamingEnabled({ AQE_DREAM_SCHEDULER_ENABLED: 'false', AQE_DREAM_EXECUTION: 'enabled' });
      isAutomaticDreamingEnabled({});
      expect(stderr).toHaveBeenCalledTimes(2);
    });

    it('the scheduler overrides no longer repeat the switch warning', () => {
      expect(resolveDreamSchedulerEnvOverrides({ AQE_DREAM_SCHEDULER_ENABLED: 'maybe' }).warnings).toEqual([]);
    });
  });
});

describe('#1581 dream policy: scheduler overrides', () => {
  it('returns no overrides and no warnings when nothing is set', () => {
    expect(resolveDreamSchedulerEnvOverrides({})).toEqual({ overrides: {}, warnings: [] });
  });

  it('reads valid interval, threshold and quality-failure values', () => {
    const { overrides, warnings } = resolveDreamSchedulerEnvOverrides({
      AQE_DREAM_SCHEDULE_INTERVAL_MS: '300000',
      AQE_DREAM_EXPERIENCE_THRESHOLD: ' 50 ',
      AQE_DREAM_ON_QUALITY_FAILURE: 'false',
    });
    expect(warnings).toEqual([]);
    expect(overrides).toEqual({
      autoScheduleIntervalMs: 300000,
      experienceThreshold: 50,
      enableQualityGateFailureTrigger: false,
    });
  });

  it.each(['abc', '-5', '1.5', '0', '999', '59999', '2147483648', '5e5'])(
    'rejects AQE_DREAM_SCHEDULE_INTERVAL_MS=%j with a warning and keeps the default',
    (value) => {
      const { overrides, warnings } = resolveDreamSchedulerEnvOverrides({ AQE_DREAM_SCHEDULE_INTERVAL_MS: value });
      expect(overrides.autoScheduleIntervalMs).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('Invalid AQE_DREAM_SCHEDULE_INTERVAL_MS')]);
    },
  );

  it.each(['abc', '-1', '0', '2.5', '1000001'])(
    'rejects AQE_DREAM_EXPERIENCE_THRESHOLD=%j with a warning and keeps the default',
    (value) => {
      const { overrides, warnings } = resolveDreamSchedulerEnvOverrides({ AQE_DREAM_EXPERIENCE_THRESHOLD: value });
      expect(overrides.experienceThreshold).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('Invalid AQE_DREAM_EXPERIENCE_THRESHOLD')]);
    },
  );

  it('rejects an unreadable AQE_DREAM_ON_QUALITY_FAILURE with a warning', () => {
    const { overrides, warnings } = resolveDreamSchedulerEnvOverrides({ AQE_DREAM_ON_QUALITY_FAILURE: 'sometimes' });
    expect(overrides.enableQualityGateFailureTrigger).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining('Invalid AQE_DREAM_ON_QUALITY_FAILURE')]);
  });
});

// ---------------------------------------------------------------------------
// DreamScheduler and engine-level guards (process.env stubbed per test)
// ---------------------------------------------------------------------------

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
  };
}

function mockEventBus() {
  return {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn(), active: true }),
    subscribeToChannel: vi.fn(),
    getHistory: vi.fn().mockResolvedValue([]),
    dispose: vi.fn(),
  } as unknown as EventBus & { subscribe: ReturnType<typeof vi.fn> };
}

async function makeScheduler(config = {}) {
  const engine = mockEngine();
  const eventBus = mockEventBus();
  const scheduler = new DreamScheduler(
    { dreamEngine: engine as never, eventBus },
    { enableExperienceTrigger: true, experienceThreshold: 2, ...config },
  );
  await scheduler.initialize();
  return { scheduler, engine, eventBus };
}

const experience = (id: string) => ({
  id, agentType: 'a', domain: 'test-generation', taskType: 't', success: true, duration: 1, timestamp: new Date(),
});

describe('#1581 DreamScheduler honours the switches', () => {
  const schedulers: DreamScheduler[] = [];
  beforeEach(() => resetDreamSchedulerProcessGate());
  afterEach(async () => {
    for (const s of schedulers.splice(0)) await s.dispose();
    vi.unstubAllEnvs();
  });

  it('runs automatically by default (control)', async () => {
    const { scheduler, eventBus } = await makeScheduler();
    schedulers.push(scheduler);
    scheduler.start();
    expect(scheduler.getStatus().running).toBe(true);
    expect(eventBus.subscribe).toHaveBeenCalledWith('quality-assessment:gate:completed', expect.any(Function));
  });

  it('AQE_DREAM_SCHEDULER_ENABLED=false: no timer, no event triggers, no experience trigger', async () => {
    vi.stubEnv('AQE_DREAM_SCHEDULER_ENABLED', 'false');
    const { scheduler, engine, eventBus } = await makeScheduler({ enableDomainMilestoneTrigger: true });
    schedulers.push(scheduler);
    scheduler.start();

    expect(scheduler.getStatus().running).toBe(false);
    expect(scheduler.getStatus().timeUntilNextDream).toBeNull();
    expect(eventBus.subscribe).not.toHaveBeenCalled();
    scheduler.recordExperience(experience('e1'));
    scheduler.recordExperience(experience('e2'));
    scheduler.recordExperience(experience('e3'));
    await Promise.resolve();
    expect(engine.dream).not.toHaveBeenCalled();
    expect(scheduler.getStatus().experienceCount).toBe(0);
  });

  it('AQE_DREAM_SCHEDULER_ENABLED=false: a manual trigger still dreams', async () => {
    vi.stubEnv('AQE_DREAM_SCHEDULER_ENABLED', 'off');
    const { scheduler, engine } = await makeScheduler();
    schedulers.push(scheduler);

    await scheduler.triggerDream(1000);
    expect(engine.dream).toHaveBeenCalledTimes(1);
  });

  it('AQE_DREAM_EXECUTION=disabled: a manual trigger is refused before concepts are loaded', async () => {
    vi.stubEnv('AQE_DREAM_EXECUTION', 'disabled');
    const { scheduler, engine } = await makeScheduler();
    schedulers.push(scheduler);
    scheduler.start();

    expect(scheduler.getStatus().running).toBe(false);
    await expect(scheduler.triggerDream(1000)).rejects.toBeInstanceOf(DreamExecutionDisabledError);
    expect(engine.ensureConceptsLoaded).not.toHaveBeenCalled();
    expect(engine.dream).not.toHaveBeenCalled();
  });

  it('applies valid interval/threshold/quality overrides over the passed config', async () => {
    vi.stubEnv('AQE_DREAM_SCHEDULE_INTERVAL_MS', '120000');
    vi.stubEnv('AQE_DREAM_EXPERIENCE_THRESHOLD', '50');
    vi.stubEnv('AQE_DREAM_ON_QUALITY_FAILURE', 'false');
    const { scheduler, eventBus } = await makeScheduler({ autoScheduleIntervalMs: 999_999 });
    schedulers.push(scheduler);
    scheduler.start();

    expect(scheduler.getStatus().timeUntilNextDream).toBe(120000);
    expect(scheduler.getStatus().experienceThreshold).toBe(50);
    expect(eventBus.subscribe).not.toHaveBeenCalledWith('quality-assessment:gate:completed', expect.any(Function));
  });

  it('keeps timed dreams minTimeBetweenDreamsMs apart even when every attempt fails', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, engine } = await makeScheduler({
        autoScheduleIntervalMs: 60_000,
        minTimeBetweenDreamsMs: 300_000,
        enableExperienceTrigger: false,
        enableQualityGateFailureTrigger: false,
      });
      schedulers.push(scheduler);
      engine.dream.mockRejectedValue(new Error('not enough concepts'));
      scheduler.start();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(engine.dream).toHaveBeenCalledTimes(1);
      // Before #1581 the failed attempt was retried every interval (60 s).
      await vi.advanceTimersByTimeAsync(200_000);
      expect(engine.dream).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(engine.dream).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('two schedulers in one process: timers firing together run one timed dream', async () => {
    vi.useFakeTimers();
    try {
      const config = {
        autoScheduleIntervalMs: 60_000, minTimeBetweenDreamsMs: 300_000,
        enableExperienceTrigger: false, enableQualityGateFailureTrigger: false,
      };
      const a = await makeScheduler(config);
      const b = await makeScheduler(config);
      schedulers.push(a.scheduler, b.scheduler);
      a.scheduler.start();
      b.scheduler.start();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(a.engine.dream.mock.calls.length + b.engine.dream.mock.calls.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips a timed dream when the store already has a cycle from the last 5 minutes', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, engine } = await makeScheduler({
        autoScheduleIntervalMs: 60_000, minTimeBetweenDreamsMs: 300_000,
        enableExperienceTrigger: false, enableQualityGateFailureTrigger: false,
      });
      schedulers.push(scheduler);
      // Another process started a cycle 30 s before this timer fires.
      (engine as Record<string, unknown>).getLatestCycleStartMs = vi.fn(() => Date.now() - 30_000);
      scheduler.start();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(engine.dream).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores an invalid interval and keeps the passed config', async () => {
    vi.stubEnv('AQE_DREAM_SCHEDULE_INTERVAL_MS', '-5');
    const { scheduler } = await makeScheduler({ autoScheduleIntervalMs: 600_000 });
    schedulers.push(scheduler);
    scheduler.start();

    expect(scheduler.getStatus().timeUntilNextDream).toBe(600_000);
  });
});

describe('#1581 engine-level entry points refuse while AQE_DREAM_EXECUTION=disabled', () => {
  afterEach(() => vi.unstubAllEnvs());

  // The guard runs before initialization, so the policy error wins even on an
  // engine that never opened a database.
  it.each([
    ['dream', (e: DreamEngine) => e.dream(1000)],
    ['commitDreamResult', (e: DreamEngine) => e.commitDreamResult({} as never)],
    ['loadPatternsAsConcepts', (e: DreamEngine) => e.loadPatternsAsConcepts([])],
    ['loadFailuresAsConcepts', (e: DreamEngine) => e.loadFailuresAsConcepts([])],
    ['loadSuccessesAsConcepts', (e: DreamEngine) => e.loadSuccessesAsConcepts([])],
    ['ensureConceptsLoaded', (e: DreamEngine) => e.ensureConceptsLoaded()],
  ])('DreamEngine.%s', async (_name, call) => {
    vi.stubEnv('AQE_DREAM_EXECUTION', 'disabled');
    await expect(call(new DreamEngine())).rejects.toBeInstanceOf(DreamExecutionDisabledError);
  });

  it('SpeculativeDreamer.dream refuses the whole run without calling the engine', async () => {
    vi.stubEnv('AQE_DREAM_EXECUTION', 'disabled');
    const engine = { dream: vi.fn(), commitDreamResult: vi.fn(), cancelCount: 0 };
    const dreamer = new SpeculativeDreamer(engine as never);
    await expect(dreamer.dream(BUILT_IN_STRATEGIES.slice(0, 2))).rejects.toBeInstanceOf(DreamExecutionDisabledError);
    expect(engine.dream).not.toHaveBeenCalled();
  });

  it('DreamEngine.dream is not refused with only AQE_DREAM_SCHEDULER_ENABLED=false', async () => {
    vi.stubEnv('AQE_DREAM_SCHEDULER_ENABLED', 'false');
    // Uninitialized engine: the call gets past the policy guard and fails on
    // initialization instead.
    await expect(new DreamEngine().dream(1000)).rejects.toThrow(/not initialized/i);
  });
});
