/**
 * Agentic QE v3 - Impact Dependency Traversal
 *
 * Walks incoming dependencies from the changed files, first the direct
 * dependents and then the transitive ones up to the requested depth. Every
 * read that fails is recorded (#1665), so a failed read is never reported as
 * an empty graph and a partial walk keeps the files it did observe.
 */

import { Severity } from '../../../shared/types';
import { toErrorMessage } from '../../../shared/error-utils.js';
import { DependencyAnalysisStatus, DependencyLookupFailure, ImpactedFile } from '../interfaces';
import { IKnowledgeGraphService } from './knowledge-graph';

const MAX_REPORTED_FAILURES = 10;
const MAX_ERROR_LENGTH = 200;
const SEVERITY_ORDER: readonly Severity[] = ['info', 'low', 'medium', 'high', 'critical'];

/** How the analyzer scores and names the files the walk finds. */
export interface TraversalScoring {
  riskScore(file: string, inDegree: number, outDegree: number, distance: number): number;
  fileName(path: string): string;
  /** One entry per file, in the analyzer's order. */
  deduplicate(files: ImpactedFile[]): ImpactedFile[];
}

export interface DependencyTraversal {
  directImpact: ImpactedFile[];
  transitiveImpact: ImpactedFile[];
  status: DependencyAnalysisStatus;
}

interface DependentNode {
  id: string;
  path: string;
  inDegree: number;
  outDegree: number;
}

interface DependentRead {
  nodes: DependentNode[];
  edges: Array<{ source: string; target: string; type: string }>;
}

function oneLine(message: string): string {
  const line = message.replace(/\s+/g, ' ').trim();
  return line.length > MAX_ERROR_LENGTH ? `${line.slice(0, MAX_ERROR_LENGTH - 3)}...` : line;
}

/** One-line summary of a traversal status. */
export function describeDependencyAnalysis(status: Omit<DependencyAnalysisStatus, 'summary'>): string {
  const cutoff = status.depthLimitedFiles > 0
    ? `; ${status.depthLimitedFiles} file(s) at depth ${status.maxDepth} not expanded (depth limit)`
    : '';
  switch (status.status) {
    case 'complete':
      return `complete (${status.lookups} dependency read(s))${cutoff}`;
    case 'partial':
      return `partial: ${status.failedLookups} of ${status.lookups} dependency read(s) failed; dependents may be missing${cutoff}`;
    case 'failed':
      return `failed: all ${status.lookups} dependency read(s) failed; dependents are unknown`;
  }
}

/**
 * Risk for an incomplete traversal: at least 'medium', because the dependents
 * that could not be read can only add risk. The observed level is kept.
 */
export function qualifyRisk(observed: Severity, status: DependencyAnalysisStatus): Severity {
  if (status.status === 'complete') return observed;
  return SEVERITY_ORDER.indexOf(observed) < SEVERITY_ORDER.indexOf('medium') ? 'medium' : observed;
}

/** Recommendation for an incomplete traversal, or undefined when it completed. */
export function traversalRecommendation(status: DependencyAnalysisStatus): string | undefined {
  if (status.status === 'complete') return undefined;
  const paths = status.failures.slice(0, 3).map((f) => f.path).join(', ');
  const more = status.failedLookups > 3 ? ', ...' : '';
  const observed = status.observedRiskLevel ? ` (observed: ${status.observedRiskLevel})` : '';
  return `Dependency traversal ${status.status === 'failed' ? 'failed' : 'was incomplete'}: ` +
    `${status.failedLookups} of ${status.lookups} dependency read(s) failed (${paths}${more}). ` +
    `Impacted files and risk${observed} are provisional - rebuild the code index and re-run`;
}

class LookupRecorder {
  lookups = 0;
  failedLookups = 0;
  readonly failures: DependencyLookupFailure[] = [];

  constructor(private readonly graph: IKnowledgeGraphService) {}

  /** Read one file's direct dependents, or undefined when the read failed. */
  async read(path: string, phase: DependencyLookupFailure['phase'], distance: number): Promise<DependentRead | undefined> {
    this.lookups++;
    let error: string;
    try {
      const result = await this.graph.mapDependencies({ files: [path], direction: 'incoming', depth: 1 });
      if (result.success) return result.value;
      error = toErrorMessage(result.error);
    } catch (thrown) {
      error = toErrorMessage(thrown);
    }
    this.failedLookups++;
    if (this.failures.length < MAX_REPORTED_FAILURES) {
      this.failures.push({ path, phase, distance, error: oneLine(error) || 'unknown error' });
    }
    return undefined;
  }
}

/**
 * Walk incoming dependencies of `changedFiles`. Files at `depth` are reported
 * but their dependents are not read; that cutoff is scope, not a failure.
 */
export async function traverseDependents(
  graph: IKnowledgeGraphService,
  changedFiles: readonly string[],
  depth: number,
  scoring: TraversalScoring
): Promise<DependencyTraversal> {
  const recorder = new LookupRecorder(graph);
  const found: ImpactedFile[] = [];

  for (const changedFile of changedFiles) {
    const read = await recorder.read(changedFile, 'direct', 0);
    if (!read) continue;
    for (const node of read.nodes) {
      if (node.path === changedFile) continue;
      const edge = read.edges.find((e) => e.target === node.id || e.source === node.id);
      found.push({
        file: node.path,
        reason: `Directly ${edge?.type || 'depends on'} ${scoring.fileName(changedFile)}`,
        distance: 1,
        riskScore: scoring.riskScore(node.path, node.inDegree, node.outDegree, 1),
      });
    }
  }

  const directImpact = scoring.deduplicate(found);
  const transitive: ImpactedFile[] = [];
  const visited = new Set<string>([...changedFiles, ...directImpact.map((d) => d.file)]);
  const queue = directImpact.map((d) => ({ file: d.file, distance: 1 }));
  let depthLimitedFiles = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.distance >= depth) {
      depthLimitedFiles++;
      continue;
    }
    const read = await recorder.read(current.file, 'transitive', current.distance);
    if (!read) continue;
    for (const node of read.nodes) {
      if (visited.has(node.path) || node.path === current.file) continue;
      visited.add(node.path);
      const distance = current.distance + 1;
      transitive.push({
        file: node.path,
        reason: `Transitively depends via ${scoring.fileName(current.file)}`,
        distance,
        riskScore: scoring.riskScore(node.path, node.inDegree, node.outDegree, distance),
      });
      queue.push({ file: node.path, distance });
    }
  }

  const { lookups, failedLookups, failures } = recorder;
  const base = {
    status: failedLookups === 0 ? 'complete' : failedLookups === lookups ? 'failed' : 'partial',
    lookups,
    failedLookups,
    failures,
    maxDepth: depth,
    depthLimitedFiles,
  } as const;
  return {
    directImpact,
    transitiveImpact: scoring.deduplicate(transitive),
    status: { ...base, summary: describeDependencyAnalysis(base) },
  };
}
