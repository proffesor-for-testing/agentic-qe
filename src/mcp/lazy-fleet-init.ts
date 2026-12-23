/**
 * Lazy fleet init for an MCP server started in an uninitialized project
 * (#1498).
 *
 * The server starts without a store. Before each tool call `gateToolCall()`
 * decides, from the tool's store access (tool-store-access.ts):
 *
 * - a `write` tool runs the fleet init the old startup ran (once: concurrent
 *   first writes share one init), which creates the store and starts the
 *   deferred subsystems, then the call proceeds. A failed init is returned
 *   as the call's result, and the next write tries again;
 * - a `read` tool answers "project not initialized" and creates nothing;
 * - a `none` tool, and every tool once the fleet exists, proceeds as before.
 *
 * `fleet_init` itself proceeds with the caller's parameters (after any init
 * already in flight). Nothing here is active unless the entry point enabled
 * it, so initialized and database-free projects are unaffected.
 *
 * @module mcp/lazy-fleet-init
 */

import { toolStoreAccess } from './tool-store-access.js';
import { toErrorMessage } from '../shared/error-utils.js';

/** The outcome of an init: the shape of a fleet_init tool result. */
export interface LazyInitResult {
  success: boolean;
  error?: string;
}

/** What a read-only tool returns in a project with no store. */
export const PROJECT_NOT_INITIALIZED_RESULT = Object.freeze({
  success: false,
  code: 'project_not_initialized',
  error: 'Project not initialized: no AQE store yet, so there is nothing to report. '
    + 'Run `aqe init`, call fleet_init, or use a tool that does work (it sets the project up).',
});

export type GateOutcome =
  | { proceed: true }
  | { proceed: false; result: Record<string, unknown> };

interface LazyFleetState {
  init: () => Promise<LazyInitResult>;
  isReady: () => boolean;
  inFlight: Promise<LazyInitResult> | null;
  runs: number;
}

let state: LazyFleetState | null = null;

/**
 * Turn the gate on. `init` creates the fleet (and with it the store);
 * `isReady` reports whether a fleet exists already (e.g. after fleet_init).
 */
export function enableLazyFleetInit(init: () => Promise<LazyInitResult>, isReady: () => boolean): void {
  state = { init, isReady, inFlight: null, runs: 0 };
}

/** How many lazy inits have started (tests, diagnostics). */
export function lazyFleetInitRuns(): number {
  return state?.runs ?? 0;
}

function startInit(toolName: string, active: LazyFleetState): Promise<LazyInitResult> {
  active.runs++;
  process.stderr.write(`[MCP] Project not initialized: initializing the fleet for ${toolName}\n`);
  const run = active.init()
    .catch((error: unknown): LazyInitResult => ({
      success: false, error: `Failed to initialize fleet: ${toErrorMessage(error)}`,
    }))
    .then((result) => {
      // A failed init is not memoized: the next write tries again.
      if (!result.success && active.inFlight === run) active.inFlight = null;
      return result;
    });
  active.inFlight = run;
  return run;
}

/** Decide whether the call to `toolName` may run now (see module doc). */
export async function gateToolCall(toolName: string): Promise<GateOutcome> {
  const active = state;
  if (!active) return { proceed: true };
  if (active.isReady()) {
    state = null;
    return { proceed: true };
  }

  if (toolName === 'fleet_init') {
    if (active.inFlight) await active.inFlight;
    return { proceed: true };
  }

  const access = toolStoreAccess(toolName);
  if (access === 'none') return { proceed: true };
  if (access === 'read') return { proceed: false, result: { ...PROJECT_NOT_INITIALIZED_RESULT } };

  const result = await (active.inFlight ?? startInit(toolName, active));
  if (!result.success) {
    return { proceed: false, result: { success: false, error: result.error ?? 'Failed to initialize fleet' } };
  }
  return { proceed: true };
}

/** Test-only: turn the gate off. */
export function _resetLazyFleetInitForTests(): void {
  state = null;
}
