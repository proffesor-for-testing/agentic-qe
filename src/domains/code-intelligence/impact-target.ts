/**
 * Agentic QE v3 - Impact Target Expansion
 *
 * Turns the path given to an impact analysis into the changed-file list, the
 * same way for `aqe code impact <target>` and the `code_impact` MCP tool
 * (#1654 CLI/MCP parity).
 */

import { walkSourceFiles } from '../../shared/io/source-file-discovery.js';

/** Directory depth walked below a directory target. */
export const IMPACT_TARGET_MAX_DEPTH = 2;

/** At most this many source files from one target are analyzed. */
export const IMPACT_TARGET_MAX_FILES = 10;

/**
 * Source files under `targetPath` (absolute), or the file itself. Test files
 * are left out of a directory walk, as the CLI always has.
 */
export function expandImpactTarget(targetPath: string): string[] {
  return walkSourceFiles(targetPath, { maxDepth: IMPACT_TARGET_MAX_DEPTH }).slice(0, IMPACT_TARGET_MAX_FILES);
}
