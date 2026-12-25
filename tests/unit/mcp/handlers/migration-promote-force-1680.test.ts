/**
 * #1680: migration_promote must reject a non-boolean `force` instead of
 * treating it as truthy and promoting past a blocked stage gate.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const promote = vi.fn();

vi.mock('../../../../src/persistence/rvf-migration-coordinator.js', () => ({
  RvfMigrationCoordinator: {
    getInstance: () => ({
      initialize: vi.fn().mockResolvedValue(undefined),
      promote,
    }),
    resetInstance: vi.fn(),
  },
}));

import {
  handleMigrationPromote,
  resetMigrationHandlers,
} from '../../../../src/mcp/handlers/migration-handlers.js';

const blockedResult = {
  promoted: false,
  previousStage: 2,
  newStage: 2,
  result: { canPromote: false, currentStage: 2, targetStage: 3, checks: [], summary: 'Blocked' },
};

describe('handleMigrationPromote force validation (#1680)', () => {
  beforeEach(() => {
    resetMigrationHandlers();
    promote.mockReset();
    promote.mockReturnValue(blockedResult);
  });

  it.each([['not-a-boolean'], ['true'], ['false'], [1], [0], [{}], [[]]])(
    'rejects force=%j without touching the coordinator',
    async (force) => {
      const res = await handleMigrationPromote({ force });

      expect(res.success).toBe(false);
      expect(res.data).toBeNull();
      expect(res.error).toMatch(/force must be a boolean/);
      expect(promote).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['omitted', {}, false],
    ['null', { force: null }, false],
    ['false', { force: false }, false],
    ['true', { force: true }, true],
  ])('accepts force %s and passes %s to the coordinator', async (_label, params, expected) => {
    const res = await handleMigrationPromote(params as { force?: unknown });

    expect(res.success).toBe(true);
    expect(promote).toHaveBeenCalledWith(expected);
  });

  // #1703: the not-applicable status and its reason reach the MCP result.
  it('passes a not-applicable status and reason through to data', async () => {
    promote.mockReturnValue({ ...blockedResult, status: 'not-applicable', rvfInUse: false, reason: 'RVF off' });

    const res = await handleMigrationPromote({ force: true });

    expect(res.data).toMatchObject({ promoted: false, newStage: 2, status: 'not-applicable', rvfInUse: false, reason: 'RVF off' });
  });

  it('accepts a call with no params object', async () => {
    const res = await handleMigrationPromote();

    expect(res.success).toBe(true);
    expect(promote).toHaveBeenCalledWith(false);
  });
});
