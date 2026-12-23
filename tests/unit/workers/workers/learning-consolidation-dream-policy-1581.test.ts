/**
 * #1581: the learning-consolidation worker's dream step is an automatic
 * dream, so it is skipped while AQE_DREAM_SCHEDULER_ENABLED=false or
 * AQE_DREAM_EXECUTION=disabled. The rest of the consolidation is unaffected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { engineCtor } = vi.hoisted(() => ({ engineCtor: vi.fn() }));

vi.mock('../../../../src/learning/dream/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/learning/dream/index.js')>();
  class SpyDreamEngine {
    constructor() {
      engineCtor();
    }
    async initialize(): Promise<void> {
      throw new Error('stop here: the engine was opened');
    }
    async close(): Promise<void> { /* nothing */ }
  }
  return { ...actual, DreamEngine: SpyDreamEngine };
});

import { LearningConsolidationWorker } from '../../../../src/workers/workers/learning-consolidation';

const patterns = Array.from({ length: 12 }, (_, i) => ({
  id: `p${i}`, type: 'test', domain: 'test-generation', pattern: `pattern ${i}`,
  confidence: 0.9, effectiveness: 0.8, usageCount: 3, lastUsed: new Date(), createdAt: new Date(),
}));

const context = {
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
};

type RunDream = (ctx: unknown, p: unknown[], f: unknown[], r: unknown[]) => Promise<{ insights: number; patternsCreated: number }>;

function runDream(worker: LearningConsolidationWorker) {
  return (worker as unknown as { runDreamCycle: RunDream }).runDreamCycle(context, patterns, [], []);
}

describe('LearningConsolidationWorker dream step and the #1581 switches', () => {
  beforeEach(() => engineCtor.mockReset());
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['AQE_DREAM_SCHEDULER_ENABLED', 'false'],
    ['AQE_DREAM_EXECUTION', 'disabled'],
  ])('%s=%s: skips the dream without opening an engine', async (name, value) => {
    vi.stubEnv(name, value);

    const result = await runDream(new LearningConsolidationWorker());

    expect(result).toEqual({ insights: 0, patternsCreated: 0 });
    expect(engineCtor).not.toHaveBeenCalled();
  });

  it('control: with the switches unset the worker opens an engine', async () => {
    await runDream(new LearningConsolidationWorker());

    expect(engineCtor).toHaveBeenCalledTimes(1);
  });
});
