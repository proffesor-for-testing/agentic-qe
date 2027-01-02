/**
 * Agentic QE v3 - Code Intelligence Domain Interface
 * Knowledge Graph, semantic search, impact analysis
 */

import { Result, Severity } from '../../shared/types';

// ============================================================================
// Domain API
// ============================================================================

export interface CodeIntelligenceAPI {
  /** Index codebase into Knowledge Graph */
  index(request: IndexRequest): Promise<Result<IndexResult, Error>>;

  /** Semantic code search (O(log n) with HNSW) */
  search(request: SearchRequest): Promise<Result<SearchResults, Error>>;

  /** Analyze change impact */
  analyzeImpact(request: ImpactRequest): Promise<Result<ImpactAnalysis, Error>>;

  /** Map dependencies */
  mapDependencies(request: DependencyRequest): Promise<Result<DependencyMap, Error>>;

  /** Query Knowledge Graph */
  queryKG(request: KGQueryRequest): Promise<Result<KGQueryResult, Error>>;
}

// ============================================================================
// Request/Response Types
// ============================================================================

export interface IndexRequest {
  paths: string[];
  /**
   * The directory or file the caller asked to index, before it was expanded
   * into `paths`. Used to resolve the project root for metrics (#994).
   */
  target?: string;
  incremental?: boolean;
  includeTests?: boolean;
  languages?: string[];
}

export interface IndexResult {
  filesIndexed: number;
  nodesCreated: number;
  edgesCreated: number;
  duration: number;
  errors: IndexError[];
  /**
   * Non-fatal warnings surfaced during indexing — e.g. files whose language has
   * no dependency extractor, so `deps`/`impact` will show 0 edges for them (#511).
   */
  warnings?: string[];
  /**
   * Requested paths that were not indexed, with the reason (#1096): missing,
   * not a regular file, resolving outside the project root (e.g. through a
   * symlink), or excluded by the language/test filters. None of them counts
   * toward `filesIndexed`.
   */
  skipped?: SkippedIndexPath[];
}

export type IndexSkipReason =
  | 'not-found'
  | 'not-a-file'
  | 'outside-project-root'
  | 'unreadable'
  | 'excluded-by-language'
  | 'excluded-test-file'
  /** #1350: the file has more than one hardlink and the reader's policy refuses it. */
  | 'hardlinked';

export interface SkippedIndexPath {
  path: string;
  reason: IndexSkipReason;
}

export interface IndexError {
  file: string;
  error: string;
  line?: number;
}

export interface SearchRequest {
  query: string;
  type: 'semantic' | 'exact' | 'fuzzy';
  scope?: string[];
  limit?: number;
  filters?: SearchFilter[];
}

export interface SearchFilter {
  field: string;
  operator: 'eq' | 'contains' | 'gt' | 'lt';
  value: unknown;
}

export interface SearchResults {
  results: SearchResult[];
  total: number;
  searchTime: number;
  /**
   * #1224, semantic searches only: 'vector' when an embedding model ranked the
   * results, 'lexical-only' when none was available and query words were
   * matched against the indexed text instead (`reason` says why).
   * #1231: 'partial-vector' when only some indexed files have a vector; the
   * others were matched by text (hits with `matchType: 'lexical'`) and
   * `coverage` gives the counts.
   */
  mode?: 'vector' | 'partial-vector' | 'lexical-only';
  reason?: string;
  /** #1231, semantic searches that ranked by vector: how many indexed files have a vector. */
  coverage?: SearchVectorCoverage;
}

export interface SearchVectorCoverage {
  indexedFiles: number;
  filesWithVector: number;
}

export interface SearchResult {
  file: string;
  line?: number;
  snippet: string;
  score: number;
  highlights: string[];
  metadata?: Record<string, unknown>;
  /** #1224: how a semantic hit was found; its score is a text-match score when 'lexical'. */
  matchType?: 'vector' | 'lexical';
}

export interface ImpactRequest {
  changedFiles: string[];
  depth?: number;
  includeTests?: boolean;
}

export interface ImpactAnalysis {
  directImpact: ImpactedFile[];
  transitiveImpact: ImpactedFile[];
  /** Candidate tests to run (unique paths). Not evidence that the change is covered (#1630). */
  impactedTests: string[];
  riskLevel: Severity;
  recommendations: string[];
  /** #1630: why each candidate in `impactedTests` was proposed. */
  testCandidates?: TestCandidate[];
  /** #1630: whether test discovery ran to completion, so a failed lookup is not read as "no tests". */
  testDiscovery?: TestDiscoveryStatus;
  /** #1630: coverage of the change, separate from the candidate list. */
  coverage?: ImpactCoverageStatus;
  /**
   * #1665: whether every dependency read succeeded, so a failed read is not
   * reported as an empty graph. Records stored before #1665 lack it; their
   * completeness is unknown.
   */
  dependencyAnalysis?: DependencyAnalysisStatus;
}

/** #1665: one dependency read that failed, so that file's dependents are unknown. */
export interface DependencyLookupFailure {
  /** File whose dependents could not be read. */
  path: string;
  /** 'direct': a changed file; 'transitive': a dependent found on the way. */
  phase: 'direct' | 'transitive';
  /** Distance of `path` from the changed files (0 for a changed file). */
  distance: number;
  /** Error message, on one line and at most 200 characters. */
  error: string;
}

export interface DependencyAnalysisStatus {
  /**
   * complete: every dependency read succeeded (no dependents means none exist
   * in the index); partial: some reads failed, so dependents may be missing;
   * failed: no read succeeded, so "no dependents" says nothing.
   */
  status: 'complete' | 'partial' | 'failed';
  /** Dependency reads attempted. */
  lookups: number;
  /** Dependency reads that failed. */
  failedLookups: number;
  /** The first 10 failed reads, in the order they ran, to retry them. */
  failures: DependencyLookupFailure[];
  /** Traversal depth requested. A cutoff at this depth is scope, not a failure. */
  maxDepth: number;
  /** Dependents found at the depth limit whose own dependents were not read. */
  depthLimitedFiles: number;
  /**
   * Risk computed from the files that were read, when traversal was
   * incomplete. `riskLevel` is then at least 'medium', because missing
   * dependents can only add risk.
   */
  observedRiskLevel?: Severity;
  /** One line naming the status, for display. */
  summary: string;
}

/**
 * How static test discovery proposed a candidate (#1630).
 * - changed_test: the changed file is itself a test
 * - dependency_candidate: the test reaches the changed file through the import graph
 * - name_candidate: the test file name matches the changed file's basename
 * - hypergraph_candidate: the code hypergraph linked the test to the changed file
 */
export type TestDiscoveryReason =
  | 'changed_test'
  | 'dependency_candidate'
  | 'name_candidate'
  | 'hypergraph_candidate';

export interface TestCandidate {
  path: string;
  /** Every reason that proposed this path; one path can have several. */
  reasons: TestDiscoveryReason[];
}

/**
 * A lookup that contributed test candidates (#1654).
 * - static: static discovery (changed tests, import graph, file names) ran
 * - hypergraph: the code hypergraph proposed at least one candidate
 */
export type TestDiscoverySource = 'static' | 'hypergraph';

export interface TestDiscoveryStatus {
  /**
   * Outcome of static discovery:
   * complete: every lookup ran (zero candidates means none were found);
   * partial: some lookups failed, so candidates may be missing;
   * failed: no lookup succeeded, so "no candidates" says nothing;
   * skipped: static discovery was not requested. Hypergraph candidates can
   * still be present; `sources` and `summary` say so (#1654).
   */
  status: 'complete' | 'partial' | 'failed' | 'skipped';
  /** Unique candidate paths from every source. */
  candidateCount: number;
  errors: string[];
  /** #1654: lookups that ran or proposed candidates, in the order they ran. */
  sources?: TestDiscoverySource[];
  /** #1654: one line naming the status and where the candidates came from. */
  summary?: string;
}

export interface ImpactCoverageStatus {
  /**
   * 'unknown' when no test execution evidence is available. Static candidates
   * never make coverage known, so they never lower the risk level.
   */
  status: 'unknown';
  reason: string;
}

export interface ImpactedFile {
  file: string;
  reason: string;
  distance: number;
  riskScore: number;
}

export interface DependencyRequest {
  files: string[];
  direction: 'incoming' | 'outgoing' | 'both';
  depth?: number;
}

export interface DependencyMap {
  nodes: DependencyNode[];
  edges: DependencyEdge[];
  cycles: string[][];
  metrics: DependencyMetrics;
}

export interface DependencyNode {
  id: string;
  path: string;
  type: 'module' | 'class' | 'function' | 'file';
  inDegree: number;
  outDegree: number;
}

export interface DependencyEdge {
  source: string;
  target: string;
  type: 'import' | 'call' | 'extends' | 'implements';
}

export interface DependencyMetrics {
  totalNodes: number;
  totalEdges: number;
  avgDegree: number;
  maxDepth: number;
  cyclomaticComplexity: number;
}

export interface KGQueryRequest {
  query: string;
  type: 'cypher' | 'natural-language';
  limit?: number;
}

export interface KGQueryResult {
  nodes: KGNode[];
  edges: KGEdge[];
  metadata: Record<string, unknown>;
}

export interface KGNode {
  id: string;
  label: string;
  properties: Record<string, unknown>;
}

export interface KGEdge {
  source: string;
  target: string;
  type: string;
  properties?: Record<string, unknown>;
}
