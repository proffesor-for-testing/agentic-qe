/**
 * Agentic QE v3 - Agent MCP Handlers
 * Agent listing, spawning, and management handlers
 *
 * ADR-039: Integrated with load balancer for intelligent agent selection
 */

import { getFleetState, isFleetInitialized, assignAgentLevel, getAgentLevel } from './core-handlers';
import {
  ToolResult,
  AgentListParams,
  AgentSpawnParams,
  AgentMetricsParams,
} from '../types';
import { DomainName } from '../../shared/types';
import type { TaskExecution } from '../../coordination/queen-types';
import { MetricsCollector } from '../metrics';
import { getLoadBalancer } from '../load-balancer.js';
import { toErrorMessage } from '../../shared/error-utils.js';

// ============================================================================
// Agent List Handler
// ============================================================================

interface AgentTeamInfo {
  domain: string;
  role: 'lead' | 'teammate';
  teamSize: number;
}

interface AgentInfoResponse {
  id: string;
  domain: DomainName;
  type: string;
  status: string;
  name?: string;
  startedAt?: string;
  level?: string;
  team?: AgentTeamInfo;
}

export async function handleAgentList(
  params: AgentListParams
): Promise<ToolResult<AgentInfoResponse[]>> {
  if (!isFleetInitialized()) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  const { queen } = getFleetState();

  try {
    let agents = params.domain
      ? queen!.getAgentsByDomain(params.domain)
      : queen!.listAllAgents();

    // Filter by status if specified
    if (params.status) {
      agents = agents.filter((a) => a.status === params.status);
    }

    // Apply limit if specified (use typeof check to handle limit: 0)
    if (typeof params.limit === 'number') {
      agents = agents.slice(0, params.limit);
    }

    // Build team membership lookup from DomainTeamManager
    const teamLookup = new Map<string, AgentTeamInfo>();
    const teamManager = queen!.getDomainTeamManager?.();
    if (teamManager) {
      const teams = teamManager.listDomainTeams();
      for (const team of teams) {
        const teamSize = 1 + team.teammateIds.length;
        teamLookup.set(team.leadAgentId, { domain: team.domain, role: 'lead', teamSize });
        for (const tid of team.teammateIds) {
          teamLookup.set(tid, { domain: team.domain, role: 'teammate', teamSize });
        }
      }
    }

    const result: AgentInfoResponse[] = agents.map((agent) => {
      const levelInfo = getAgentLevel(agent.id);
      return {
        id: agent.id,
        domain: agent.domain,
        type: agent.type,
        status: agent.status,
        name: agent.name,
        startedAt: agent.startedAt?.toISOString(),
        level: levelInfo?.level,
        team: teamLookup.get(agent.id),
      };
    });

    return {
      success: true,
      data: result,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to list agents: ${toErrorMessage(error)}`,
    };
  }
}

// ============================================================================
// Agent Spawn Handler
// ============================================================================

interface AgentSpawnResult {
  agentId: string;
  domain: DomainName;
  type: string;
  status: 'spawned' | 'queued';
  capabilities: string[];
  /** Hierarchical level: lead (first in domain) or worker (subsequent) */
  level?: string;
}

export async function handleAgentSpawn(
  params: AgentSpawnParams
): Promise<ToolResult<AgentSpawnResult>> {
  if (!isFleetInitialized()) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  const { queen } = getFleetState();

  try {
    const result = await queen!.requestAgentSpawn(
      params.domain,
      params.type || 'worker',
      params.capabilities || ['general']
    );

    if (!result.success) {
      return {
        success: false,
        error: result.error.message,
      };
    }

    // ADR-039: Register spawned agent with load balancer
    const balancer = getLoadBalancer();
    balancer.registerAgent(result.value);

    // Assign hierarchical level based on topology
    const level = assignAgentLevel(result.value, params.domain);

    return {
      success: true,
      data: {
        agentId: result.value,
        domain: params.domain,
        type: params.type || 'worker',
        status: 'spawned',
        capabilities: params.capabilities || ['general'],
        level,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to spawn agent: ${toErrorMessage(error)}`,
    };
  }
}

// ============================================================================
// Agent Metrics Handler
// ============================================================================

interface AgentMetrics {
  agentId?: string;
  /**
   * #1748: tasks the Queen assigned to THIS agent, counted from the Queen's
   * task records (finished tasks are kept for one hour). An agent that was
   * never assigned a task reports zeros, not fleet totals.
   */
  taskStats?: {
    scope: 'agent';
    completed: number;
    failed: number;
    /** Assigned tasks not finished yet (queued, assigned or running). */
    inProgress: number;
    /** Mean ms of this agent's completed tasks; null when none completed. */
    averageDuration: number | null;
  };
  /**
   * #1748: whole-fleet counts, the same for every agent (see fleet_status).
   * active/idle/completed/failed count agents by their actual status.
   */
  fleet?: {
    scope: 'fleet';
    totalAgents: number;
    activeAgents: number;
    idleAgents: number;
    completedAgents: number;
    failedAgents: number;
    /** activeAgents / totalAgents (0 for an empty fleet). */
    utilization: number;
  };
  /**
   * #1695: CPU and memory of the MCP server process that hosts every agent.
   * Agents run in-process, so no per-agent figure is measured; these numbers
   * are the same host process for every agent and are labelled as such.
   */
  processResourceStats?: {
    scope: 'mcp-server-process';
    /** Server process CPU percent over the last sample interval. */
    cpu: number;
    /** Server process V8 heap used as a percent of heap total. */
    memory: number;
  };
}

/** Task counts for one agent from the Queen's task executions (#1748). */
function agentTaskStats(
  tasks: readonly TaskExecution[],
  agentId: string
): NonNullable<AgentMetrics['taskStats']> {
  let completed = 0;
  let failed = 0;
  let inProgress = 0;
  let durationTotal = 0;
  let durationCount = 0;
  for (const t of tasks) {
    if (!t.assignedAgents.includes(agentId)) continue;
    if (t.status === 'completed') {
      completed++;
      if (t.startedAt && t.completedAt) {
        durationTotal += Math.max(0, t.completedAt.getTime() - t.startedAt.getTime());
        durationCount++;
      }
    } else if (t.status === 'failed') {
      failed++;
    } else if (t.status !== 'cancelled') {
      inProgress++;
    }
  }
  return {
    scope: 'agent',
    completed,
    failed,
    inProgress,
    averageDuration: durationCount > 0 ? Math.round(durationTotal / durationCount) : null,
  };
}

export async function handleAgentMetrics(
  params: AgentMetricsParams
): Promise<ToolResult<AgentMetrics>> {
  if (!isFleetInitialized()) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  // #1681: metrics are only reported for an agent that exists, the same
  // lookup agent_status uses; an unknown id is not given fleet/host numbers.
  if (typeof params.agentId !== 'string' || params.agentId.trim() === '') {
    return {
      success: false,
      error: "Missing required parameter 'agentId' (string). Use agent_list to find agent IDs.",
    };
  }

  const { queen } = getFleetState();

  try {
    if (!queen!.listAllAgents().some((a) => a.id === params.agentId)) {
      return {
        success: false,
        error: `Agent not found: ${params.agentId}`,
      };
    }

    const result: AgentMetrics = { agentId: params.agentId };

    // #1748: per-agent task figures come from the Queen's task records for
    // this agent. MetricsCollector.getAgentTaskStats() is not used: nothing in
    // the task path feeds it, so it would report zeros for every agent.
    if (!params.metric || params.metric === 'all' || params.metric === 'tasks') {
      result.taskStats = agentTaskStats(queen!.listTasks(), params.agentId);
    }

    // #1748: fleet counts are labelled as fleet scope, never as the agent's.
    if (!params.metric || params.metric === 'all') {
      const agents = queen!.listAllAgents();
      const count = (status: string): number => agents.filter((a) => a.status === status).length;
      const activeAgents = count('running');
      result.fleet = {
        scope: 'fleet',
        totalAgents: agents.length,
        activeAgents,
        idleAgents: count('idle'),
        completedAgents: count('completed'),
        failedAgents: count('failed'),
        utilization: agents.length > 0 ? activeAgents / agents.length : 0,
      };
    }

    // #1695: resource figures are the server process's, never the agent's.
    if (!params.metric || params.metric === 'all' || params.metric === 'cpu' || params.metric === 'memory') {
      const processStats = MetricsCollector.getProcessResourceStats();
      result.processResourceStats = {
        scope: 'mcp-server-process',
        cpu: processStats.cpu,
        memory: processStats.memory,
      };
    }

    return {
      success: true,
      data: result,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to get agent metrics: ${toErrorMessage(error)}`,
    };
  }
}

// ============================================================================
// Agent Status Handler (for specific agent)
// ============================================================================

interface AgentStatusParams {
  agentId: string;
}

interface AgentStatusResult {
  agentId: string;
  domain: DomainName;
  type: string;
  status: string;
  currentTask?: string;
  startedAt?: string;
  lastActivity?: string;
  capabilities: string[];
  performance?: {
    tasksCompleted: number;
    /** Mean duration in ms of completed tasks with both timestamps. */
    averageTime: number | null;
    /** Completed / (completed + failed), or null when neither was observed. */
    successRate: number | null;
  };
}

export async function handleAgentStatus(
  params: AgentStatusParams
): Promise<ToolResult<AgentStatusResult>> {
  if (!isFleetInitialized()) {
    return {
      success: false,
      error: 'Fleet not initialized. Call fleet_init first.',
    };
  }

  const { queen } = getFleetState();

  try {
    // Find the agent across all domains
    const allAgents = queen!.listAllAgents();
    const agent = allAgents.find((a) => a.id === params.agentId);

    if (!agent) {
      return {
        success: false,
        error: `Agent not found: ${params.agentId}`,
      };
    }

    const { completed, failed, averageDuration } = agentTaskStats(queen!.listTasks(), agent.id);
    const finished = completed + failed;

    const result: AgentStatusResult = {
      agentId: agent.id,
      domain: agent.domain,
      type: agent.type,
      status: agent.status,
      startedAt: agent.startedAt?.toISOString(),
      capabilities: [], // Would need to track in agent info
      performance: {
        tasksCompleted: completed,
        averageTime: averageDuration,
        successRate: finished > 0 ? completed / finished : null,
      },
    };

    return {
      success: true,
      data: result,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to get agent status: ${toErrorMessage(error)}`,
    };
  }
}
