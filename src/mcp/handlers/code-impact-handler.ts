/**
 * Agentic QE v3 - code_impact MCP handler (#1654)
 *
 * Runs change impact analysis over MCP through the same code-intelligence
 * domain API that `aqe code impact` calls (coordinator.analyzeImpact, with the
 * hypergraph enhancement), so the two paths return the same analysis for the
 * same target. `code_index` only indexes; before #1654 no MCP tool reached the
 * impact analysis.
 *
 * @module mcp/handlers/code-impact-handler
 */

import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { ToolResult } from '../types.js';
import { getFleetState, isFleetInitialized } from './core-handlers.js';
import { requirePayloadFiles, requirePayloadPath } from '../../shared/io/payload-path-guard.js';
import { expandImpactTarget } from '../../domains/code-intelligence/impact-target.js';
import type { ImpactAnalysis, ImpactRequest } from '../../domains/code-intelligence/interfaces.js';
import type { Result } from '../../shared/types';
import { toErrorMessage } from '../../shared/error-utils.js';

export const CODE_IMPACT_TOOL = 'code_impact';

/** Same default as `aqe code impact --depth`. */
export const CODE_IMPACT_DEFAULT_DEPTH = 3;
export const CODE_IMPACT_MAX_DEPTH = 10;
export const CODE_IMPACT_MAX_CHANGED_FILES = 200;

export interface CodeImpactParams {
  /** File or directory to analyze, expanded like `aqe code impact <target>`. */
  target?: string;
  /** Explicit changed files (a changeset); deleted files inside the project are accepted. */
  changedFiles?: string[];
  depth?: number;
  /** Run static test discovery (CLI: --include-tests). Default false, as in the CLI. */
  includeTests?: boolean;
}

export interface CodeImpactResult extends ImpactAnalysis {
  /** The absolute paths that were analyzed. */
  changedFiles: string[];
}

interface CodeIntelligenceImpactAPI {
  analyzeImpact(request: ImpactRequest): Promise<Result<ImpactAnalysis, Error>>;
}

function result(
  startTime: number,
  outcome: { success: true; data: CodeImpactResult } | { success: false; error: string },
): ToolResult<CodeImpactResult> {
  return {
    ...outcome,
    metadata: {
      executionTime: Date.now() - startTime,
      timestamp: new Date().toISOString(),
      requestId: uuidv4(),
      domain: 'code-intelligence',
      toolName: CODE_IMPACT_TOOL,
      dataSource: 'real',
    },
  };
}

function fail(startTime: number, error: string): ToolResult<CodeImpactResult> {
  return result(startTime, { success: false, error });
}

function readDepth(value: unknown): number | string {
  if (value === undefined) return CODE_IMPACT_DEFAULT_DEPTH;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > CODE_IMPACT_MAX_DEPTH) {
    return `'depth' must be an integer from 1 to ${CODE_IMPACT_MAX_DEPTH}`;
  }
  return value;
}

/** Resolve the caller's target or changedFiles to absolute paths inside the project. */
async function resolveChangedFiles(params: CodeImpactParams): Promise<string[] | string> {
  const context = `Invalid ${CODE_IMPACT_TOOL} params`;
  const hasTarget = params.target !== undefined;
  const hasFiles = params.changedFiles !== undefined;
  if (hasTarget === hasFiles) {
    return `${context}: pass exactly one of 'target' (a file or directory) or 'changedFiles' (an array of paths)`;
  }

  if (hasTarget) {
    const confined = await requirePayloadPath(CODE_IMPACT_TOOL, 'target', params.target, { allowDirectory: true });
    if (!confined.success) return confined.error.message;
    return expandImpactTarget(path.resolve(confined.value));
  }

  if (Array.isArray(params.changedFiles) && params.changedFiles.length > CODE_IMPACT_MAX_CHANGED_FILES) {
    return `${context}: 'changedFiles' has ${params.changedFiles.length} entries; the limit is ${CODE_IMPACT_MAX_CHANGED_FILES}`;
  }
  const confined = await requirePayloadFiles(CODE_IMPACT_TOOL, 'changedFiles', params.changedFiles, { allowMissing: true });
  if (!confined.success) return confined.error.message;
  return confined.value.map((file) => path.resolve(file));
}

/**
 * Analyze the impact of a change. Read-mostly: the analysis is stored in the
 * code-intelligence history, as the CLI command stores it.
 */
export async function handleCodeImpact(params: CodeImpactParams): Promise<ToolResult<CodeImpactResult>> {
  const startTime = Date.now();

  if (!isFleetInitialized()) {
    return fail(startTime, 'Fleet not initialized. Call fleet_init first.');
  }

  const depth = readDepth(params.depth);
  if (typeof depth === 'string') return fail(startTime, `Invalid ${CODE_IMPACT_TOOL} params: ${depth}`);
  if (params.includeTests !== undefined && typeof params.includeTests !== 'boolean') {
    return fail(startTime, `Invalid ${CODE_IMPACT_TOOL} params: 'includeTests' must be a boolean`);
  }

  const changedFiles = await resolveChangedFiles(params);
  if (typeof changedFiles === 'string') return fail(startTime, changedFiles);
  if (changedFiles.length === 0) {
    return fail(startTime, params.target !== undefined
      ? `No source files to analyze in ${params.target}`
      : `Invalid ${CODE_IMPACT_TOOL} params: 'changedFiles' is empty`);
  }

  try {
    const { kernel } = getFleetState();
    const api = await kernel?.getDomainAPIAsync?.<CodeIntelligenceImpactAPI>('code-intelligence');
    if (!api) return fail(startTime, 'Code intelligence domain not available');

    const analysis = await api.analyzeImpact({
      changedFiles,
      depth,
      includeTests: params.includeTests ?? false,
    });
    if (!analysis.success) return fail(startTime, `Impact analysis failed: ${analysis.error.message}`);
    return result(startTime, { success: true, data: { changedFiles, ...analysis.value } });
  } catch (error) {
    return fail(startTime, `Impact analysis failed: ${toErrorMessage(error)}`);
  }
}
