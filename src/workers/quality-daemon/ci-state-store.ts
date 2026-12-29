/**
 * IMP-10: QE Quality Daemon — persisted CI workflow state (#1623)
 *
 * The CI monitor alerts on state transitions (#1609). This module saves the
 * last known state per workflow through the daemon's WorkerMemory, so a
 * restart compares against what was known before it instead of starting
 * from nothing. Stored data is validated on load; anything malformed is
 * dropped rather than trusted.
 */

import type { WorkerMemory } from '../interfaces';

export type WorkflowState = 'passing' | 'failing';

/** WorkerMemory key for the saved state (in the daemon's own namespace). */
export const CI_STATE_KEY = 'ci-monitor:workflow-state';

/** Upper bounds on what is read back, so a corrupt record cannot grow the map without limit. */
const MAX_STORED_WORKFLOWS = 1000;
const MAX_WORKFLOW_NAME_LENGTH = 512;

interface StoredCIState {
  readonly version: 1;
  readonly workflows: ReadonlyArray<{ readonly name: string; readonly state: WorkflowState }>;
}

export type LoadResult =
  | { readonly ok: true; readonly states: Map<string, WorkflowState> }
  | { readonly ok: false; readonly error: string };

/**
 * Read the saved state. A missing record is an empty map; a malformed record
 * keeps only its valid entries. `ok: false` means the read itself failed.
 */
export async function loadWorkflowStates(memory: WorkerMemory): Promise<LoadResult> {
  let raw: unknown;
  try {
    raw = await memory.get<unknown>(CI_STATE_KEY);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, states: parseWorkflowStates(raw) };
}

/** Save the state. Returns the serialized form that was written. */
export async function saveWorkflowStates(
  memory: WorkerMemory,
  states: ReadonlyMap<string, WorkflowState>
): Promise<string> {
  const record = toStoredState(states);
  await memory.set<StoredCIState>(CI_STATE_KEY, record);
  return JSON.stringify(record);
}

/** Stable serialized form, used to skip writes when nothing changed. */
export function serializeWorkflowStates(states: ReadonlyMap<string, WorkflowState>): string {
  return JSON.stringify(toStoredState(states));
}

export function parseWorkflowStates(raw: unknown): Map<string, WorkflowState> {
  const states = new Map<string, WorkflowState>();
  if (!raw || typeof raw !== 'object') return states;
  const { version, workflows } = raw as { version?: unknown; workflows?: unknown };
  if (version !== 1 || !Array.isArray(workflows)) return states;

  for (const entry of workflows.slice(0, MAX_STORED_WORKFLOWS)) {
    if (!entry || typeof entry !== 'object') continue;
    const { name, state } = entry as { name?: unknown; state?: unknown };
    if (typeof name !== 'string' || name.length === 0 || name.length > MAX_WORKFLOW_NAME_LENGTH) continue;
    if (state !== 'passing' && state !== 'failing') continue;
    states.set(name, state);
  }
  return states;
}

function toStoredState(states: ReadonlyMap<string, WorkflowState>): StoredCIState {
  const workflows = [...states.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_STORED_WORKFLOWS)
    .map(([name, state]) => ({ name, state }));
  return { version: 1, workflows };
}
