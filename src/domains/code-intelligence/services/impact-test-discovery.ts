/**
 * Agentic QE v3 - Impact Test Discovery
 *
 * Static discovery of candidate tests for a change (#1630). Each candidate keeps
 * every reason that proposed it, and the result reports whether discovery ran to
 * completion. Candidates are run suggestions: a test that imports a changed file,
 * or shares its basename, has not been shown to execute the changed code.
 */

import { isAbsolute, resolve } from 'node:path';
import { MemoryBackend } from '../../../kernel/interfaces';
import { toErrorMessage } from '../../../shared/error-utils.js';
import { TestCandidate, TestDiscoveryReason, TestDiscoverySource, TestDiscoveryStatus } from '../interfaces';
import { IKnowledgeGraphService } from './knowledge-graph';

const KG_NAMESPACE = 'code-intelligence:kg';
const MAX_REPORTED_ERRORS = 10;

const TEST_FILE_PATTERNS = [
  /\.test\.[tj]sx?$/,
  /\.spec\.[tj]sx?$/,
  /_test\.[tj]sx?$/,
  /test_.*\.py$/,
  /.*_test\.py$/,
  /.*_test\.go$/,
];

export interface TestDiscoveryResult {
  candidates: TestCandidate[];
  status: TestDiscoveryStatus;
}

export function isTestFilePath(path: string): boolean {
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(path));
}

/**
 * #1663: a path read back from the knowledge graph, made absolute. Indexes
 * built by MCP `code_index` before #1663 stored paths relative to the server's
 * working directory ('src/a.test.ts'); they are resolved against the working
 * directory here, as changed files are, so a candidate is reported once and in
 * the same form as the changed files and the hypergraph's candidates.
 */
export function toAbsoluteIndexPath(path: string, basePath: string = process.cwd()): string {
  return isAbsolute(path) ? path : resolve(basePath, path);
}

/**
 * A stored path in the form of the changed file it was found for: absolute
 * for an absolute changed file (`aqe code impact` and `code_impact` pass only
 * absolute paths), unchanged for a caller that passes relative paths.
 */
function asChangedFileForm(storedPath: string, changedFile: string): string {
  return isAbsolute(changedFile) ? toAbsoluteIndexPath(storedPath) : storedPath;
}

/**
 * One line for a discovery status that names where the candidates came from
 * (#1654), so "skipped" is never shown next to hypergraph candidates as if no
 * lookup had run.
 */
export function describeTestDiscovery(
  status: TestDiscoveryStatus['status'],
  sources: readonly TestDiscoverySource[]
): string {
  const hypergraph = sources.includes('hypergraph');
  switch (status) {
    case 'skipped':
      return hypergraph
        ? 'static discovery skipped; hypergraph candidates only'
        : 'skipped (static discovery not requested)';
    case 'failed':
      return hypergraph
        ? 'static discovery failed; hypergraph candidates only'
        : 'failed (no static lookup succeeded)';
    case 'partial':
      return hypergraph
        ? 'partial (some static lookups failed; hypergraph candidates added)'
        : 'partial (some static lookups failed)';
    case 'complete':
      return hypergraph ? 'complete (static discovery and hypergraph)' : 'complete (static discovery)';
  }
}

/**
 * Record the lookups behind a status and its one-line summary (#1654).
 * Metadata only: it never changes the status, the candidates or the risk.
 */
export function withDiscoverySources(
  status: TestDiscoveryStatus,
  sources: readonly TestDiscoverySource[]
): TestDiscoveryStatus {
  const unique = Array.from(new Set(sources));
  return { ...status, sources: unique, summary: describeTestDiscovery(status.status, unique) };
}

/**
 * Collects candidates per unique path, keeping every reason in first-seen order.
 */
class CandidateCollector {
  private readonly byPath = new Map<string, TestDiscoveryReason[]>();

  add(path: string, reason: TestDiscoveryReason): void {
    const reasons = this.byPath.get(path);
    if (!reasons) {
      this.byPath.set(path, [reason]);
    } else if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  }

  toArray(): TestCandidate[] {
    return Array.from(this.byPath, ([path, reasons]) => ({ path, reasons: [...reasons] }));
  }
}

/**
 * Tracks lookups so a failed search is not mistaken for "no tests found".
 */
class LookupTracker {
  private attempted = 0;
  private failed = 0;
  private readonly errors: string[] = [];

  succeeded(): void {
    this.attempted++;
  }

  failedWith(message: string): void {
    this.attempted++;
    this.failed++;
    if (this.errors.length < MAX_REPORTED_ERRORS) {
      this.errors.push(message);
    }
  }

  toStatus(candidateCount: number): TestDiscoveryStatus {
    let status: TestDiscoveryStatus['status'] = 'complete';
    if (this.failed > 0) {
      status = this.failed === this.attempted ? 'failed' : 'partial';
    }
    return { status, candidateCount, errors: [...this.errors] };
  }
}

export class ImpactTestDiscovery {
  constructor(
    private readonly memory: MemoryBackend,
    private readonly knowledgeGraph: IKnowledgeGraphService
  ) {}

  async discover(changedFiles: string[]): Promise<TestDiscoveryResult> {
    const collector = new CandidateCollector();
    const tracker = new LookupTracker();

    for (const changedFile of changedFiles) {
      if (isTestFilePath(changedFile)) {
        collector.add(changedFile, 'changed_test');
        continue;
      }
      await this.addDependencyCandidates(changedFile, collector, tracker);
      await this.addNameCandidates(changedFile, collector, tracker);
    }

    const candidates = collector.toArray();
    return { candidates, status: tracker.toStatus(candidates.length) };
  }

  /** Tests that reach the changed file through incoming import edges. */
  private async addDependencyCandidates(
    changedFile: string,
    collector: CandidateCollector,
    tracker: LookupTracker
  ): Promise<void> {
    try {
      const result = await this.knowledgeGraph.mapDependencies({
        files: [changedFile],
        direction: 'incoming',
        depth: 3,
      });
      if (!result.success) {
        tracker.failedWith(`dependency lookup failed for ${changedFile}: ${result.error.message}`);
        return;
      }
      tracker.succeeded();
      for (const node of result.value.nodes) {
        if (node.path !== changedFile && isTestFilePath(node.path)) {
          collector.add(asChangedFileForm(node.path, changedFile), 'dependency_candidate');
        }
      }
    } catch (error) {
      tracker.failedWith(`dependency lookup failed for ${changedFile}: ${toErrorMessage(error)}`);
    }
  }

  /** Indexed test files whose name matches the changed file's basename. */
  private async addNameCandidates(
    changedFile: string,
    collector: CandidateCollector,
    tracker: LookupTracker
  ): Promise<void> {
    const baseName = getBaseName(changedFile);
    const patterns = [`${baseName}.test`, `${baseName}.spec`, `test_${baseName}`, `${baseName}_test`];

    try {
      for (const pattern of patterns) {
        const keys = await this.memory.search(
          `${KG_NAMESPACE}:node:*${pattern}*`,
          10,
          // KG persists under its own namespace (#511 parity) — read it there.
          { namespace: KG_NAMESPACE }
        );
        for (const key of keys) {
          const node = await this.memory.get<{ properties: { path: string } }>(key, {
            namespace: KG_NAMESPACE,
          });
          const path = node?.properties?.path;
          if (path && isTestFilePath(path)) {
            collector.add(asChangedFileForm(path, changedFile), 'name_candidate');
          }
        }
      }
      tracker.succeeded();
    } catch (error) {
      tracker.failedWith(`name lookup failed for ${changedFile}: ${toErrorMessage(error)}`);
    }
  }
}

function getBaseName(path: string): string {
  const fileName = path.split(/[/\\]/).pop() || path;
  return fileName.replace(/\.[^.]+$/, '');
}
