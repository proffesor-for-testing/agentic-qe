/**
 * Read-only command guard (#1490, #1498).
 *
 * Commands that only report on a project's store (status, health, list and
 * stats commands) must not create one. Opening the kernel, the learning
 * system or the memory backend builds `.agentic-qe/memory.db` and friends,
 * after which the project counts as initialized. These commands call
 * `requireInitializedProject()` first and stop when it returns false.
 *
 * Commands that do real work (init, fleet init, test generate, ...) keep
 * setting the project up on first use and do not call this.
 *
 * @module cli/helpers/require-initialized
 */

import chalk from 'chalk';
import { findProjectRoot } from '../../kernel/project-root.js';
import { isProjectInitialized, describeUninitializedStore } from '../../kernel/project-store.js';

/** The error a read-only command prints in a project with no AQE store. */
export const NOT_INITIALIZED_MESSAGE = 'AQE system not initialized in this directory.';

export interface RequireInitializedOptions {
  /** Print one JSON object on stdout instead of the human-readable text. */
  json?: boolean;
  /**
   * Refuse in database-free mode too. By default an explicit
   * AQE_MEMORY_BACKEND=memory passes: nothing is written under .agentic-qe/
   * then, so a read-only command cannot create a store. `aqe status` and
   * `aqe health` report on the project's setup and always refuse (#1490).
   */
  strict?: boolean;
}

/**
 * True when the project has an AQE store (or, unless `strict`, the process is
 * database-free). Otherwise prints the
 * "not initialized" error, sets `process.exitCode = 1` and returns false,
 * without creating anything.
 */
export function requireInitializedProject(options: RequireInitializedOptions = {}): boolean {
  if (!options.strict && process.env.AQE_MEMORY_BACKEND === 'memory') return true;
  const projectRoot = findProjectRoot();
  if (isProjectInitialized(projectRoot)) return true;

  const leftover = describeUninitializedStore(projectRoot);
  if (options.json) {
    console.log(JSON.stringify({
      success: false,
      error: NOT_INITIALIZED_MESSAGE,
      hint: 'Run `aqe init` first to set up this project.',
      ...(leftover ? { leftover } : {}),
    }, null, 2));
  } else {
    console.error(chalk.red(`\nError: ${NOT_INITIALIZED_MESSAGE}`));
    if (leftover) console.error(chalk.yellow(leftover));
    console.log(chalk.yellow('Run `aqe init` first to set up this project.\n'));
  }
  process.exitCode = 1;
  return false;
}
