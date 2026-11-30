import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import type { CLIContext } from '../handlers/interfaces.js';
import { toErrorMessage } from '../../shared/error-utils.js';
import { requireInitializedProject } from './require-initialized.js';

/** How a memory subcommand uses the store. */
export interface MemoryReadyOptions {
  /**
   * The subcommand only reads (get, search, list, usage) or removes entries:
   * in a project with no AQE store it reports "not initialized" and creates
   * nothing (#1498), instead of building an empty store to read from.
   */
  readOnly?: boolean;
  /** Report "not initialized" as JSON on stdout. */
  json?: boolean;
}

export type EnsureMemoryReady = (options?: MemoryReadyOptions) => Promise<boolean>;

/**
 * Build the readiness check for `aqe memory` subcommands.
 *
 * Memory operations only need the project memory backend, so this opens
 * .agentic-qe/memory.db directly instead of booting the full v3 system
 * (kernel, Queen Coordinator, every domain coordinator, SONA engines,
 * DreamScheduler). If a fleet is already running in this process, its kernel
 * memory is used as before.
 */
export function createEnsureMemoryBackend(context: CLIContext): EnsureMemoryReady {
  let ready: Promise<boolean> | null = null;

  const open = async (): Promise<boolean> => {
    try {
      const [{ findProjectRoot }, { createKernelMemoryBackend }, { setStandaloneMemoryBackend }] =
        await Promise.all([
          import('../../kernel/project-root.js'),
          import('../../kernel/hybrid-backend.js'),
          import('../../mcp/handlers/memory-handlers.js'),
        ]);

      // Same data directory the kernel resolves when auto-initializing.
      const dataDir = path.join(findProjectRoot(), '.agentic-qe');
      // Database-free mode keeps the store in memory: no directory (#1498).
      if (process.env.AQE_MEMORY_BACKEND !== 'memory') fs.mkdirSync(dataDir, { recursive: true });

      const backend = createKernelMemoryBackend(dataDir);
      await backend.initialize();
      setStandaloneMemoryBackend(backend);
      return true;
    } catch (error) {
      console.error(chalk.red(`  Failed to open memory store: ${toErrorMessage(error)}`));
      // Callers `return` on false; main() then exits with this code, matching
      // ensureInitialized()'s failure path (#758).
      process.exitCode = 1;
      return false;
    }
  };

  return (options = {}) => {
    if (context.initialized) return Promise.resolve(true);
    if (options.readOnly && !ready && !requireInitializedProject({ json: options.json })) {
      return Promise.resolve(false);
    }
    ready ??= open();
    return ready;
  };
}
