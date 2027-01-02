/**
 * #1781: the CLI daemon (`aqe daemon start`) and the MCP background worker
 * start the quality daemon with the same notification settings. Neither
 * passes its own URL check any more; both leave the webhook to
 * NotificationService, which sends it through the shared outbound URL guard.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { configs, QualityDaemon, getDaemon } = vi.hoisted(() => {
  const configs: Array<{ source: string; config: unknown }> = [];
  class QualityDaemon {
    running = false;
    constructor(config?: unknown) {
      configs.push({ source: 'cli', config });
    }
    async start() {}
    async stop() {}
    getStatus() {
      return {};
    }
  }
  const getDaemon = vi.fn(() => ({
    start: async () => undefined,
    getStatus: () => ({ workerManager: { totalWorkers: 1 } }),
    getQualityDaemon: (config?: unknown) => {
      configs.push({ source: 'mcp', config });
      return { start: async () => undefined };
    },
  }));
  return { configs, QualityDaemon, getDaemon };
});

vi.mock('../../../src/workers/quality-daemon', () => ({ QualityDaemon }));
vi.mock('../../../src/workers/daemon.js', () => ({ getDaemon }));
vi.mock('../../../src/kernel/unified-memory.js', () => ({
  UnifiedMemoryManager: { getInstanceAsync: async () => ({}) },
}));
vi.mock('../../../src/workers/quality-daemon/persistent-memory', () => ({ PersistentWorkerMemory: class {} }));
vi.mock('../../../src/workers/quality-daemon/persistent-memory.js', () => ({ PersistentWorkerMemory: class {} }));
vi.mock('../../../src/cli/foreground-command', () => ({ activateForegroundCommand: () => () => undefined }));

import { createDaemonCommand } from '../../../src/cli/commands/daemon';
import { startBackgroundWorkers } from '../../../src/mcp/background-workers';

afterEach(() => {
  configs.length = 0;
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  vi.restoreAllMocks();
});

describe('quality daemon webhook parity (#1781)', () => {
  it('CLI and MCP start the quality daemon without a private URL validator', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await createDaemonCommand().parseAsync(['node', 'daemon', 'start'], { from: 'node' });
    await startBackgroundWorkers(vi.fn(), {});

    const cli = configs.find((c) => c.source === 'cli');
    const mcp = configs.find((c) => c.source === 'mcp');
    expect(cli, 'CLI daemon started').toBeDefined();
    expect(mcp, 'MCP quality daemon started').toBeDefined();
    const notifications = (entry: { config: unknown } | undefined) =>
      (entry?.config as { notifications?: unknown } | undefined)?.notifications;
    expect(notifications(cli)).toBeUndefined();
    expect(notifications(mcp)).toBeUndefined();
  });
});
