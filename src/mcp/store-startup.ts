/**
 * Deferred store startup for the MCP server (#1498).
 *
 * In a project with no AQE store, the MCP server starts and answers
 * `initialize` / `tools/list` without creating `.agentic-qe/`: the startup
 * steps that open or build the store (fleet auto-init, experience capture,
 * CrossPhaseHooks, ReasoningBank prewarm, background workers) are held here
 * and run when an explicit `fleet_init` succeeds.
 *
 * @module mcp/store-startup
 */

type StoreStartup = () => Promise<void>;

let deferred: StoreStartup | null = null;

/** Hold `startup` until the first successful `fleet_init`. */
export function deferStoreStartup(startup: StoreStartup): void {
  deferred = startup;
}

/** Whether store-building startup is waiting for `fleet_init`. */
export function isStoreStartupDeferred(): boolean {
  return deferred !== null;
}

/**
 * Run the held startup once (later calls are no-ops). A failure is reported
 * on stderr and does not fail the `fleet_init` that triggered it.
 */
export async function runDeferredStoreStartup(): Promise<void> {
  const startup = deferred;
  deferred = null;
  if (!startup) return;
  try {
    await startup();
  } catch (error) {
    process.stderr.write(`[MCP] WARNING: deferred store startup failed: ${
      error instanceof Error ? error.message : String(error)}\n`);
  }
}

/** Test-only: drop any held startup. */
export function _resetStoreStartupForTests(): void {
  deferred = null;
}
