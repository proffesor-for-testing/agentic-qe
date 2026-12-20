/**
 * How each built-in MCP tool uses the project store (#1498).
 *
 * In a project that was never initialized, the MCP server starts without a
 * store. This map decides what a tool call does there:
 *
 * - `write`: the tool does work that records results (generation, analysis
 *   with saveResults, memory writes, task/agent/team changes, hooks). The
 *   first such call runs the fleet init the old startup ran, then proceeds.
 * - `read`:  the tool only reports on stored or fleet state. It answers
 *   "project not initialized" instead of creating a store to read from.
 * - `none`:  the tool computes its answer from its arguments or process
 *   state and touches no store; it runs as-is. Every entry here is covered by
 *   a protocol test showing it creates nothing.
 *
 * This is deliberately separate from the MCP `annotations.readOnlyHint` in
 * tool-annotations.ts: those hints are advertised to clients (they steer
 * confirmation prompts) and are kept conservative for every built-in, while
 * this map only decides when the server may create its own store.
 *
 * When in doubt a tool is `write`: that is the behaviour every tool had
 * before #1498 (the store was created at startup).
 *
 * @module mcp/tool-store-access
 */

export type StoreAccess = 'read' | 'write' | 'none';

const READ: readonly string[] = [
  'agent_list', 'agent_metrics', 'agent_status', 'aqe_health',
  'cross_phase_query', 'cross_phase_stats', 'fleet_health', 'fleet_status',
  'format_signals', 'memory_query', 'memory_retrieve', 'memory_usage',
  'migration_check', 'migration_status', 'pipeline_list', 'pipeline_status',
  'routing_economics', 'routing_metrics', 'task_list', 'task_status',
  'team_health', 'team_list',
  'qe/analysis/token_usage', 'qe/coherence/audit', 'qe/embeddings/search',
  'qe/embeddings/stats', 'qe/mincut/health', 'qe/planning/goap_status',
];

const NONE: readonly string[] = [
  'infra_healing_status', 'model_route', 'pipeline_validate', 'session_cache_stats',
  'qe/embeddings/compare', 'qe/security/url-validate',
];

const WRITE: readonly string[] = [
  'accessibility_test', 'advisor_consult', 'agent_complete', 'agent_spawn',
  'chaos_test', 'code_impact', 'code_index', 'contract_validate', 'coverage_analyze_sublinear',
  'cross_phase_cleanup', 'cross_phase_store', 'defect_predict', 'fleet_init',
  'infra_healing_feed_output', 'infra_healing_recover', 'memory_delete',
  'memory_share', 'memory_store', 'migration_promote', 'phase_end', 'phase_start',
  'pipeline_approve', 'pipeline_load', 'pipeline_reject', 'pipeline_run',
  'quality_assess', 'requirements_validate', 'security_scan_comprehensive',
  'task_cancel', 'task_orchestrate', 'task_submit', 'team_broadcast',
  'team_message', 'team_rebalance', 'team_scale', 'test_execute_parallel',
  'test_generate_enhanced', 'validation_pipeline',
  'qe/code/c4', 'qe/coherence/check', 'qe/coherence/collapse',
  'qe/coherence/consensus', 'qe/coverage/gaps', 'qe/embeddings/generate',
  'qe/embeddings/store', 'qe/learning/dream', 'qe/learning/optimize',
  'qe/mincut/analyze', 'qe/mincut/strengthen', 'qe/planning/goap_execute',
  'qe/planning/goap_plan', 'qe/quality/gate', 'qe/qx/analyze',
  'qe/requirements/quality-criteria', 'qe/tests/load', 'qe/tests/schedule',
  'qe/visual/compare', 'qe/workflows/browser-load',
];

function build(): Readonly<Record<string, StoreAccess>> {
  const map: Record<string, StoreAccess> = Object.create(null);
  for (const [names, access] of [[READ, 'read'], [NONE, 'none'], [WRITE, 'write']] as const) {
    for (const name of names) {
      if (map[name]) throw new Error(`MCP tool ${name} is classified twice`);
      map[name] = access;
    }
  }
  return Object.freeze(map);
}

/** Every classified built-in tool and its store access. */
export const TOOL_STORE_ACCESS: Readonly<Record<string, StoreAccess>> = build();

/**
 * The store access of `name`. A tool missing from the map (a plugin or a
 * future tool) is `write`, the pre-#1498 behaviour; the classification test
 * fails for any unclassified built-in.
 */
export function toolStoreAccess(name: string): StoreAccess {
  return Object.hasOwn(TOOL_STORE_ACCESS, name) ? TOOL_STORE_ACCESS[name] : 'write';
}
