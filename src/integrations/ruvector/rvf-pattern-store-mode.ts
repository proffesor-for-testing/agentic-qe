/**
 * Whether the project's RVF pattern index (patterns.rvf) is in use.
 *
 * One answer for every component that reads or writes that index:
 * RealQEReasoningBank skips its RVF dual-writes when RVF is not in use
 * (#1690), and the migration tools then report RVF as not applicable instead
 * of comparing SQLite with an index that is empty by design (#1703).
 *
 * @module integrations/ruvector/rvf-pattern-store-mode
 */

import { isRVFPatternStoreEnabled } from './feature-flags.js';

/**
 * Why the RVF pattern index is not in use, or null when it is.
 * Read on every call, so a changed environment or flag is seen at once.
 */
export function getRvfPatternStoreDisabledReason(): string | null {
  if (process.env.AQE_RVF_MODE === 'sqlite-only') {
    return 'AQE_RVF_MODE=sqlite-only: patterns are stored in SQLite only';
  }
  if (process.env.AQE_MEMORY_BACKEND === 'memory') {
    return 'AQE_MEMORY_BACKEND=memory: the in-memory backend does not use the RVF index';
  }
  if (!isRVFPatternStoreEnabled()) {
    return 'the RVF pattern store is disabled: useRVFPatternStore is false, for example RUVECTOR_USE_RVF_PATTERN_STORE=false';
  }
  return null;
}

/** True when the project's RVF pattern index is in use. */
export function isRvfPatternStoreInUse(): boolean {
  return getRvfPatternStoreDisabledReason() === null;
}
