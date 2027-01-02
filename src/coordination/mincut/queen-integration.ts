/**
 * Agentic QE v3 - MinCut Queen Coordinator Integration
 * ADR-047: MinCut Self-Organizing QE Integration
 *
 * Integrates MinCut topology analysis with Queen Coordinator for:
 * - Real-time swarm topology health monitoring
 * - Automatic weak agent detection
 * - Health issue reporting
 * - Self-healing recommendations
 *
 * This module provides the bridge between:
 * - SwarmGraph (topology representation)
 * - MinCutHealthMonitor (health analysis)
 * - QueenCoordinator (orchestration)
 */

import { v4 as uuidv4 } from 'uuid';
import {
  DomainName,
  ALL_DOMAINS,
  Severity,
  DomainEvent,
} from '../../shared/types';
import {
  EventBus,
  AgentInfo,
  AgentCoordinator,
} from '../../kernel/interfaces';
import { QueenHealth, HealthIssue, QueenMetrics } from '../queen-coordinator';
import { SwarmGraph, createSwarmGraph } from './swarm-graph';
import { MinCutHealthMonitor, createMinCutHealthMonitor } from './mincut-health-monitor';
import { MinCutPersistence, createMinCutPersistence } from './mincut-persistence';
import {
  SwarmVertex,
  SwarmEdge,
  MinCutHealth,
  MinCutHealthConfig,
  WeakVertex,
  DEFAULT_MINCUT_HEALTH_CONFIG,
} from './interfaces';

/**
 * #1130: Queen health reads the MinCut of the fleet's own topology (domains
 * and long-lived agents). An agent spawned for one task is a leaf with a
 * single edge, so counting it would put every running task below threshold.
 */
export interface FleetMinCutHealth extends MinCutHealth {
  /** Status of the topology without task-scoped agents; this one degrades Queen health. */
  readonly fleetStatus: MinCutHealth['status'];
  /** MinCut of the topology without task-scoped agents. `minCutValue` stays the raw value. */
  readonly fleetMinCutValue: number;
  /** Running task-scoped agents left out of `fleetStatus`. */
  readonly taskAgents: number;
}

// ============================================================================
// Queen-MinCut Integration Configuration
// ============================================================================

/**
 * Configuration for Queen-MinCut integration
 */
export interface QueenMinCutConfig extends MinCutHealthConfig {
  /** Whether to automatically update graph from agent events */
  autoUpdateFromEvents: boolean;

  /** Whether to persist MinCut data to database */
  persistData: boolean;

  /** How often to save snapshots (ms) */
  snapshotIntervalMs: number;

  /** Include MinCut health in Queen health checks */
  includeInQueenHealth: boolean;

  /** Minimum severity to report as Queen health issue */
  minHealthIssueSeverity: Severity;

  /**
   * External shared graph to use instead of creating a new one.
   * When provided, enables integration with MCP tools that share the same graph.
   * This ensures data added via MCP tools is visible to QueenCoordinator.
   */
  sharedGraph?: SwarmGraph;
}

/**
 * Default integration configuration
 */
export const DEFAULT_QUEEN_MINCUT_CONFIG: QueenMinCutConfig = {
  ...DEFAULT_MINCUT_HEALTH_CONFIG,
  autoUpdateFromEvents: true,
  persistData: true,
  snapshotIntervalMs: 60000, // 1 minute
  includeInQueenHealth: true,
  minHealthIssueSeverity: 'medium',
};

// ============================================================================
// Queen-MinCut Bridge
// ============================================================================

/**
 * Bridge between MinCut topology analysis and Queen Coordinator
 */
export class QueenMinCutBridge {
  private readonly config: QueenMinCutConfig;
  private readonly graph: SwarmGraph;
  private readonly monitor: MinCutHealthMonitor;
  private readonly persistence: MinCutPersistence;

  private eventSubscriptions: Array<() => void> = [];
  /**
   * Agents with a vertex in the graph, from QueenAgentSpawned or from the
   * coordinator when the graph was built. Pruned once they complete (#1130).
   */
  private readonly spawnedAgentIds = new Set<string>();
  /** The subset spawned for a single task (#1130). */
  private readonly taskAgentIds = new Set<string>();
  private snapshotTimer: NodeJS.Timeout | null = null;
  private initialized = false;

  constructor(
    private readonly eventBus: EventBus,
    private readonly agentCoordinator: AgentCoordinator,
    config: Partial<QueenMinCutConfig> = {}
  ) {
    this.config = { ...DEFAULT_QUEEN_MINCUT_CONFIG, ...config };
    // Use shared graph if provided (enables MCP tools integration), otherwise create new
    this.graph = config.sharedGraph ?? createSwarmGraph();
    this.monitor = createMinCutHealthMonitor(this.graph, this.config, this.eventBus);
    this.persistence = createMinCutPersistence();
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /**
   * Initialize the bridge
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    // Initialize persistence
    if (this.config.persistData) {
      await this.persistence.initialize();
    }

    // Build initial graph from current agents
    await this.buildGraphFromAgents();

    // Subscribe to agent events if auto-update enabled
    if (this.config.autoUpdateFromEvents) {
      this.subscribeToEvents();
    }

    // Start health monitoring
    this.monitor.start();

    // Start snapshot persistence
    if (this.config.persistData) {
      this.startSnapshotTimer();
    }

    this.initialized = true;
  }

  /**
   * Dispose the bridge
   */
  async dispose(): Promise<void> {
    // Stop monitoring
    this.monitor.stop();

    // Stop snapshot timer
    if (this.snapshotTimer) {
      clearInterval(this.snapshotTimer);
      this.snapshotTimer = null;
    }

    // Unsubscribe from events
    for (const unsubscribe of this.eventSubscriptions) {
      unsubscribe();
    }
    this.eventSubscriptions = [];

    // Save final snapshot (best-effort — DB may be unavailable in tests or after shutdown)
    if (this.config.persistData) {
      try {
        await this.saveSnapshot();
      } catch {
        // Non-fatal: persistence failure during dispose should not crash teardown
      }
    }

    this.initialized = false;
  }

  // ==========================================================================
  // Graph Building
  // ==========================================================================

  /**
   * Build graph from current agent state
   * Note: When using a shared graph, we DON'T clear it because MCP tools
   * may have already added data that we need to preserve.
   */
  async buildGraphFromAgents(): Promise<void> {
    // Only clear if NOT using a shared graph (preserves MCP-added data)
    if (!this.config.sharedGraph) {
      this.graph.clear();
    }

    // Get all agents from coordinator
    const agents = this.agentCoordinator.listAgents();

    // Add domain coordinator vertices (one per domain)
    for (const domain of ALL_DOMAINS) {
      this.graph.addVertex({
        id: `domain:${domain}`,
        type: 'domain',
        domain,
        weight: 2.0, // Higher weight for domain coordinators
        createdAt: new Date(),
      });
    }

    // Add agent vertices
    for (const agent of agents) {
      this.addAgentVertex(agent);
      // #1130: tracked so a completed agent is pruned like a spawned one
      this.spawnedAgentIds.add(agent.id);
    }

    // Add edges based on coordination patterns
    this.buildCoordinationEdges(agents);
  }

  /**
   * Add an agent as a vertex
   */
  private addAgentVertex(agent: AgentInfo): void {
    // Extract optional properties from agent (may be present in extended AgentInfo)
    const extendedAgent = agent as AgentInfo & {
      capabilities?: string[];
      taskCount?: number;
      health?: number;
    };

    const vertex: SwarmVertex = {
      id: `agent:${agent.id}`,
      type: 'agent',
      domain: agent.domain,
      capabilities: extendedAgent.capabilities,
      weight: 1.0,
      createdAt: agent.startedAt ?? new Date(),
      metadata: {
        status: agent.status,
        taskCount: extendedAgent.taskCount ?? 0,
        health: extendedAgent.health ?? 1.0,
      },
    };

    this.graph.addVertex(vertex);

    // Connect to domain coordinator
    if (agent.domain) {
      const domainVertexId = `domain:${agent.domain}`;
      if (this.graph.hasVertex(domainVertexId)) {
        this.graph.addEdge({
          source: `agent:${agent.id}`,
          target: domainVertexId,
          weight: 1.0,
          type: 'coordination',
          bidirectional: true,
        });
      }
    }
  }

  /**
   * Build coordination edges between agents
   */
  private buildCoordinationEdges(agents: AgentInfo[]): void {
    // Group agents by domain
    const domainAgents = new Map<DomainName, AgentInfo[]>();
    for (const agent of agents) {
      if (agent.domain) {
        const existing = domainAgents.get(agent.domain) || [];
        existing.push(agent);
        domainAgents.set(agent.domain, existing);
      }
    }

    // Connect agents within same domain (mesh within domain)
    for (const [_, domainAgentList] of domainAgents) {
      for (let i = 0; i < domainAgentList.length; i++) {
        for (let j = i + 1; j < domainAgentList.length; j++) {
          this.graph.addEdge({
            source: `agent:${domainAgentList[i].id}`,
            target: `agent:${domainAgentList[j].id}`,
            weight: 0.5, // Lower weight for peer connections
            type: 'communication',
            bidirectional: true,
          });
        }
      }
    }

    // Connect domain coordinators based on workflow dependencies
    const workflowEdges: Array<[DomainName, DomainName]> = [
      ['test-generation', 'test-execution'],
      ['test-execution', 'coverage-analysis'],
      ['coverage-analysis', 'quality-assessment'],
      ['quality-assessment', 'defect-intelligence'],
      ['requirements-validation', 'test-generation'],
      ['code-intelligence', 'test-generation'],
      ['security-compliance', 'quality-assessment'],
      ['contract-testing', 'test-execution'],
      ['visual-accessibility', 'quality-assessment'],
      ['chaos-resilience', 'test-execution'],
      ['learning-optimization', 'defect-intelligence'],
    ];

    for (const [source, target] of workflowEdges) {
      const sourceId = `domain:${source}`;
      const targetId = `domain:${target}`;
      if (this.graph.hasVertex(sourceId) && this.graph.hasVertex(targetId)) {
        this.graph.addEdge({
          source: sourceId,
          target: targetId,
          weight: 1.5, // Higher weight for workflow dependencies
          type: 'workflow',
          bidirectional: false,
        });
      }
    }
  }

  // ==========================================================================
  // Event Handling
  // ==========================================================================

  /**
   * Subscribe to relevant events
   */
  private subscribeToEvents(): void {
    // Agent spawned
    const onAgentSpawned = async (event: DomainEvent) => {
      const { agentId, domain, type, capabilities, taskId } = event.payload as {
        agentId: string;
        domain: DomainName;
        type: string;
        capabilities: string[];
        taskId?: string;
      };

      this.spawnedAgentIds.add(agentId);
      if (taskId) this.taskAgentIds.add(agentId);
      // Cast to extended AgentInfo with optional properties
      this.addAgentVertex({
        id: agentId,
        name: `${domain}-${type}`,
        domain,
        type,
        status: 'running',
        startedAt: new Date(),
        capabilities,
        health: 1.0,
        taskCount: 0,
      } as AgentInfo & { capabilities?: string[]; health?: number; taskCount?: number });

      // Record in persistence
      if (this.config.persistData) {
        await this.persistence.recordHistory({
          minCutValue: this.monitor.getMinCutValue(),
          vertexCount: this.graph.vertexCount,
          edgeCount: this.graph.edgeCount,
        });
      }
    };

    // Agent stopped/terminated
    const onAgentTerminated = async (event: DomainEvent) => {
      const { agentId } = event.payload as { agentId: string };
      this.graph.removeVertex(`agent:${agentId}`);

      // Check if this degraded MinCut
      const health = this.monitor.checkHealth();
      if (health.status === 'critical') {
        await this.reportHealthIssue({
          severity: 'high',
          message: `Agent ${agentId} termination caused critical MinCut degradation`,
          timestamp: new Date(),
        });
      }
    };

    // Agent status changed
    const onAgentStatusChanged = async (event: DomainEvent) => {
      const { agentId, status } = event.payload as {
        agentId: string;
        status: string;
        domain: DomainName;
      };

      const vertexId = `agent:${agentId}`;
      const vertex = this.graph.getVertex(vertexId);

      if (vertex) {
        // Update vertex with new status
        this.graph.addVertex({
          ...vertex,
          metadata: {
            ...vertex.metadata,
            status,
          },
        });
      }
    };

    // Task coordination (agent-to-agent communication)
    const onTaskCoordination = async (event: DomainEvent) => {
      const { fromAgent, toAgent } = event.payload as {
        fromAgent: string;
        toAgent: string;
        messageType: string;
      };

      const sourceId = `agent:${fromAgent}`;
      const targetId = `agent:${toAgent}`;

      if (this.graph.hasVertex(sourceId) && this.graph.hasVertex(targetId)) {
        const existingEdge = this.graph.getEdge(sourceId, targetId);
        if (existingEdge) {
          // Increase weight for active communication
          this.graph.addEdge({
            ...existingEdge,
            weight: Math.min(existingEdge.weight + 0.1, 3.0),
            lastActivity: new Date(),
            messageCount: (existingEdge.messageCount ?? 0) + 1,
          });
        } else {
          // Create new edge
          this.graph.addEdge({
            source: sourceId,
            target: targetId,
            weight: 0.5,
            type: 'communication',
            bidirectional: true,
            lastActivity: new Date(),
            messageCount: 1,
          });
        }
      }
    };

    // A16: these handlers existed but were never actually subscribed — the
    // topology graph only ever saw its static domain-coordinator scaffold,
    // never a real agent, no matter how many agents Queen actually spawned.
    // `QueenCoordinator.publishEvent()` prefixes every event with "Queen"
    // (e.g. `AgentSpawned` -> `QueenAgentSpawned`); only that one has a real
    // publisher today (`queen-coordinator.ts`). The other three are wired to
    // the same convention so they activate automatically if/when a publisher
    // for agent termination / status-change / cross-agent coordination is
    // added — they are current no-ops otherwise, not fabricated coverage.
    const spawnedSub = this.eventBus.subscribe('QueenAgentSpawned', onAgentSpawned);
    const terminatedSub = this.eventBus.subscribe('QueenAgentTerminated', onAgentTerminated);
    const statusSub = this.eventBus.subscribe('QueenAgentStatusChanged', onAgentStatusChanged);
    const taskCoordSub = this.eventBus.subscribe('QueenTaskCoordination', onTaskCoordination);
    this.eventSubscriptions.push(
      () => spawnedSub.unsubscribe(),
      () => terminatedSub.unsubscribe(),
      () => statusSub.unsubscribe(),
      () => taskCoordSub.unsubscribe(),
    );
  }

  // ==========================================================================
  // Health Integration
  // ==========================================================================

  /**
   * Get MinCut health for inclusion in Queen health
   */
  getMinCutHealth(): MinCutHealth {
    return this.monitor.getHealth();
  }

  /**
   * Issue #205 fix: Check if topology is empty/fresh (no agents spawned yet)
   *
   * Note: Domain coordinator vertices and workflow edges are always created,
   * so we check for actual agent vertices instead of raw counts.
   */
  private isEmptyTopology(): boolean {
    // Empty if no agent vertices (domain coordinators don't count - they're always present)
    const agentVertices = this.graph.getVerticesByType('agent');
    return agentVertices.length === 0;
  }

  /**
   * Convert MinCut alerts to Queen health issues
   */
  getHealthIssuesFromMinCut(): HealthIssue[] {
    // Issue #205 fix: Don't report issues for fresh/empty topology
    // Empty topology is expected for fresh installs - not an error condition
    if (this.isEmptyTopology()) {
      return [];
    }

    const alerts = this.monitor.getActiveAlerts();
    const issues: HealthIssue[] = [];

    for (const alert of alerts) {
      // Map MinCut severity to Queen severity
      const severity = this.mapSeverity(alert.severity);

      // Only include if meets minimum severity
      if (this.severityValue(severity) >= this.severityValue(this.config.minHealthIssueSeverity)) {
        issues.push({
          severity,
          message: `MinCut: ${alert.message}`,
          timestamp: alert.timestamp,
        });
      }
    }

    // Add issues for weak vertices
    const weakVertices = this.monitor.getWeakVertices();
    // #1130: a task-scoped agent is a leaf by design, not a weak point of the fleet
    const fleetWeakVertices = weakVertices.filter(weak => !this.isTaskAgentVertex(weak.vertex.id));
    for (const weak of fleetWeakVertices.slice(0, 3)) { // Top 3 weak vertices
      if (weak.riskScore > 0.7) {
        issues.push({
          severity: 'high',
          message: `Weak agent topology: ${weak.reason} (risk: ${(weak.riskScore * 100).toFixed(0)}%)`,
          timestamp: new Date(),
          domain: weak.vertex.domain,
        });
      }
    }

    return issues;
  }

  /**
   * #1130: nothing publishes QueenAgentTerminated, so a finished task agent
   * stayed in the topology and kept the fleet degraded after its run. Drop the
   * vertex of every tracked agent that completed normally or that the
   * coordinator no longer lists. A failed long-lived agent keeps its vertex
   * (see failedAgentIssues), so a crash never makes the fleet look healthier.
   * #1763: a task agent ends `failed` when its task failed. That failure is
   * the task's, reported in the task counts and the domain circuit breaker,
   * so the agent is dropped like a completed one instead of degrading the
   * fleet for the life of the server.
   * Returns the tracked long-lived agents that failed.
   */
  private pruneCompletedAgents(): AgentInfo[] {
    if (this.spawnedAgentIds.size === 0) return [];
    const byId = new Map(this.agentCoordinator.listAgents().map(agent => [agent.id, agent]));
    const failed: AgentInfo[] = [];
    for (const agentId of this.spawnedAgentIds) {
      const agent = byId.get(agentId);
      const taskAgent = this.taskAgentIds.has(agentId);
      if (agent?.status === 'failed' && !taskAgent) {
        failed.push(agent);
        continue;
      }
      const finished = agent?.status === 'completed' || agent?.status === 'failed';
      if (agent && !finished) continue;
      this.graph.removeVertex(`agent:${agentId}`);
      this.spawnedAgentIds.delete(agentId);
      this.taskAgentIds.delete(agentId);
    }
    return failed;
  }

  /** #1130: one issue per failed long-lived agent (#1763: task agents are pruned). */
  private failedAgentIssues(failed: AgentInfo[]): HealthIssue[] {
    return failed.map(agent => ({
      severity: 'high' as const,
      message: `Agent ${agent.id} (${agent.type}) failed`,
      timestamp: new Date(),
      domain: agent.domain,
    }));
  }

  private isTaskAgentVertex(vertexId: string): boolean {
    return vertexId.startsWith('agent:') && this.taskAgentIds.has(vertexId.slice('agent:'.length));
  }

  /**
   * #1130: MinCut health with the fleet reading next to the raw one. The fleet
   * reading drops task-scoped agents from a copy of the graph; the raw graph,
   * its value and its alerts are unchanged.
   */
  getFleetMinCutHealth(): FleetMinCutHealth {
    const raw = this.getMinCutHealth();
    if (this.taskAgentIds.size === 0) {
      return { ...raw, fleetStatus: raw.status, fleetMinCutValue: raw.minCutValue, taskAgents: 0 };
    }
    const fleetGraph = this.graph.clone();
    for (const agentId of this.taskAgentIds) fleetGraph.removeVertex(`agent:${agentId}`);
    const fleet = createMinCutHealthMonitor(fleetGraph, this.config).getHealth();
    return {
      ...raw,
      fleetStatus: fleet.status,
      fleetMinCutValue: fleet.minCutValue,
      taskAgents: this.taskAgentIds.size,
    };
  }

  /**
   * Extend Queen health with MinCut metrics
   */
  extendQueenHealth(baseHealth: QueenHealth): QueenHealth & { minCut?: FleetMinCutHealth } {
    if (!this.config.includeInQueenHealth) {
      return baseHealth;
    }

    const failedAgents = this.pruneCompletedAgents();
    const minCutHealth = this.getFleetMinCutHealth();
    // #1130: with only task-scoped agents the fleet topology is idle, and the
    // raw alerts describe those agents, not the fleet.
    const minCutIssues = minCutHealth.fleetStatus === 'idle' ? [] : this.getHealthIssuesFromMinCut();

    // Issue #205 fix: Only degrade status for actual critical issues
    // 'idle' status is normal for fresh installs - don't degrade health
    let status = baseHealth.status;
    if ((minCutHealth.fleetStatus === 'critical' || failedAgents.length > 0) && status === 'healthy') {
      status = 'degraded';
    }
    // Note: 'idle' status does NOT trigger degradation - it's expected for fresh systems

    return {
      ...baseHealth,
      status,
      issues: [...baseHealth.issues, ...this.failedAgentIssues(failedAgents), ...minCutIssues],
      minCut: minCutHealth,
    };
  }

  /**
   * Extend Queen metrics with MinCut data
   */
  extendQueenMetrics(baseMetrics: QueenMetrics): QueenMetrics & {
    minCutValue?: number;
    weakVertexCount?: number;
    topologyDensity?: number;
  } {
    const health = this.monitor.getHealth();
    const stats = this.graph.getStats();

    return {
      ...baseMetrics,
      minCutValue: health.minCutValue,
      weakVertexCount: health.weakVertexCount,
      topologyDensity: stats.density,
    };
  }

  // ==========================================================================
  // Persistence
  // ==========================================================================

  /**
   * Save current graph snapshot
   */
  private async saveSnapshot(): Promise<void> {
    if (!this.config.persistData) return;

    const snapshot = this.graph.snapshot();
    await this.persistence.saveSnapshot(snapshot);
  }

  /**
   * Start periodic snapshot saving
   */
  private startSnapshotTimer(): void {
    this.snapshotTimer = setInterval(async () => {
      // A16: skip the periodic write entirely when no real agents have
      // spawned yet — the domain-coordinator scaffold is static, so an
      // empty-of-agents graph produces the exact same degenerate reading
      // (14 vertices, mincut 0.0) every tick forever, which is noise, not
      // signal. The dispose()-time final snapshot still runs unconditionally
      // since that's a single row, not a recurring accumulation.
      if (this.isEmptyTopology()) return;

      await this.saveSnapshot();

      // Also record history
      await this.persistence.recordHistory({
        minCutValue: this.monitor.getMinCutValue(),
        vertexCount: this.graph.vertexCount,
        edgeCount: this.graph.edgeCount,
      });
    }, this.config.snapshotIntervalMs);
  }

  // ==========================================================================
  // Graph Access
  // ==========================================================================

  /**
   * Get the swarm graph
   */
  getGraph(): SwarmGraph {
    return this.graph;
  }

  /**
   * Get the health monitor
   */
  getMonitor(): MinCutHealthMonitor {
    return this.monitor;
  }

  /**
   * Get the persistence layer
   */
  getPersistence(): MinCutPersistence {
    return this.persistence;
  }

  /**
   * Get current MinCut value
   */
  getMinCutValue(): number {
    return this.monitor.getMinCutValue();
  }

  /**
   * Get weak vertices
   */
  getWeakVertices(): WeakVertex[] {
    return this.monitor.getWeakVertices();
  }

  /**
   * Check if topology is critical
   */
  isTopologyCritical(): boolean {
    return this.monitor.isCritical();
  }

  // ==========================================================================
  // Manual Graph Updates
  // ==========================================================================

  /**
   * Manually add a vertex
   */
  addVertex(vertex: SwarmVertex): void {
    this.graph.addVertex(vertex);
  }

  /**
   * Manually add an edge
   */
  addEdge(edge: SwarmEdge): void {
    this.graph.addEdge(edge);
  }

  /**
   * Manually remove a vertex
   */
  removeVertex(vertexId: string): boolean {
    return this.graph.removeVertex(vertexId);
  }

  /**
   * Refresh graph from current agents
   */
  async refreshGraph(): Promise<void> {
    await this.buildGraphFromAgents();
  }

  // ==========================================================================
  // Private Helpers
  // ==========================================================================

  private async reportHealthIssue(issue: HealthIssue): Promise<void> {
    await this.eventBus.publish({
      id: uuidv4(),
      type: 'MinCutHealthIssue',
      source: 'mincut-bridge' as DomainName,
      timestamp: new Date(),
      payload: { issue },
    });
  }

  private mapSeverity(minCutSeverity: Severity): Severity {
    return minCutSeverity;
  }

  private severityValue(severity: Severity): number {
    const values: Record<Severity, number> = {
      critical: 5,
      high: 4,
      medium: 3,
      low: 2,
      info: 1,
    };
    return values[severity];
  }
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a Queen-MinCut bridge
 */
export function createQueenMinCutBridge(
  eventBus: EventBus,
  agentCoordinator: AgentCoordinator,
  config?: Partial<QueenMinCutConfig>
): QueenMinCutBridge {
  return new QueenMinCutBridge(eventBus, agentCoordinator, config);
}
