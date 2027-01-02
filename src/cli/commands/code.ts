/**
 * Agentic QE v3 - Code Command
 *
 * Provides code intelligence analysis.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import type { CLIContext } from '../handlers/interfaces.js';
import { walkSourceFiles, SOURCE_EXTENSIONS } from '../utils/file-discovery.js';
import { type OutputFormat, toJSON } from '../utils/ci-output.js';
import { documentOnlyStdout } from '../utils/document-stdout.js';
import { complexityNoSourcesDocument } from '../utils/no-data-documents.js';
import type { C4DiagramResult } from '../../shared/c4-model';
import { expandImpactTarget } from '../../domains/code-intelligence/impact-target.js';
import { describeTestDiscovery } from '../../domains/code-intelligence/services/impact-test-discovery.js';
import type { DependencyAnalysisStatus, TestDiscoveryStatus } from '../../domains/code-intelligence/interfaces.js';

export function createCodeCommand(
  context: CLIContext,
  cleanupAndExit: (code: number) => Promise<never>,
  ensureInitialized: () => Promise<boolean>
): Command {
  const codeCmd = new Command('code')
    .description('Code intelligence analysis')
    .argument('<action>', 'Action (index|search|impact|deps|complexity|c4)')
    .argument('[target]', 'Target path or query')
    .option('--depth <depth>', 'Analysis depth', '3')
    .option('--include-tests', 'Include test files')
    .option('--incremental', 'Incremental indexing (index action only)')
    .option('--git-since <ref>', 'Index changes since git ref (index action only)')
    .option('--level <level>', 'C4 level for c4 action (context|container|component|all)', 'all')
    .option('-F, --format <format>', 'Output format (text|json)', 'text')
    .option('-o, --output <path>', 'Write output to file')
    .addHelpText('after', `
Examples:
  aqe code index src/                  Index source files into knowledge graph
  aqe code index src/ --incremental    Incremental index (only changed files)
  aqe code index . --git-since HEAD~5  Index files changed in last 5 commits
  aqe code search "authentication"     Semantic code search
  aqe code impact src/auth/            Analyze change impact
  aqe code deps src/                   Map dependencies
  aqe code complexity src/             Analyze code complexity metrics
  aqe code c4 .                        Generate C4 architecture diagrams (Mermaid)
  aqe code c4 src/ --level component   Only the C4 component diagram
  aqe code c4 . --format json -o c4.json   Full C4 result as JSON
`)
    .action(async (action: string, target: string, options) => {
      // #1704: with -F json stdout carries exactly one document: progress goes
      // to stderr, and a failure prints {success: false, error} and exits 1.
      const format = (options.format || 'text') as OutputFormat;
      const out = documentOnlyStdout(format === 'json');
      const exitWith = async (code: number): Promise<never> => {
        if (code !== 0 && format === 'json' && !out.emitted) {
          out.emit(toJSON({ success: false, error: out.lastLine ?? `aqe code ${action} failed` }), options.output);
        }
        return cleanupAndExit(code);
      };
      if (!await ensureInitialized()) return await exitWith(1);

      try {
        const codeAPI = await context.kernel!.getDomainAPIAsync!<{
          index(request: { paths: string[]; target?: string; incremental?: boolean; includeTests?: boolean; languages?: string[] }): Promise<{ success: boolean; value?: unknown; error?: Error }>;
          search(request: { query: string; type: string; limit?: number }): Promise<{ success: boolean; value?: unknown; error?: Error }>;
          analyzeImpact(request: { changedFiles: string[]; depth?: number; includeTests?: boolean }): Promise<{ success: boolean; value?: unknown; error?: Error }>;
          mapDependencies(request: { files: string[]; direction: string; depth?: number }): Promise<{ success: boolean; value?: unknown; error?: Error }>;
          getSemanticAnalyzer(): { analyze(code: string): Promise<{ success: boolean; value?: { concepts: string[]; patterns: string[]; complexity: { cyclomatic: number; cognitive: number; halstead: { vocabulary: number; length: number; difficulty: number; effort: number; time: number; bugs: number } }; dependencies: string[]; suggestions: string[] }; error?: Error }> } | null;
          getCoordinator?(): {
            generateC4Diagrams(projectPath: string, options?: Record<string, unknown>): Promise<{ success: boolean; value?: C4DiagramResult; error?: Error }>;
          } | null;
        }>('code-intelligence');

        if (!codeAPI) {
          console.log(chalk.red('Code intelligence domain not available'));
          return await exitWith(1);
        }

        const path = await import('path');
        const parsedDepth = parseInt(options.depth);
        if (isNaN(parsedDepth) || parsedDepth < 1) {
          console.log(chalk.red(`Invalid --depth value: "${options.depth}" (must be a positive integer)`));
          return await exitWith(1);
        }

        if (action === 'index') {
          const incremental = options.incremental || false;
          const gitSince = options.gitSince as string | undefined;
          const label = incremental ? 'Incrementally indexing' : 'Indexing';
          console.log(chalk.blue(`\n ${label} codebase at ${target || '.'}${gitSince ? ` (since ${gitSince})` : ''}...\n`));

          const targetPath = path.resolve(target || '.');
          let paths: string[];

          if (gitSince) {
            const { getGitRefError } = await import('../../shared/git/ref-validation.js');
            const refError = getGitRefError(gitSince, '--git-since ref');
            if (refError) {
              console.log(chalk.red(refError));
              return await exitWith(1);
            }
            // Use git diff to find changed files since the ref
            // SEC: Use execFileSync with array args to prevent shell injection (CWE-78)
            const { execFileSync } = await import('child_process');
            try {
              const diffOutput = execFileSync(
                'git',
                ['diff', '--name-only', '--diff-filter=ACMR', gitSince, '--', targetPath],
                { encoding: 'utf-8', cwd: process.cwd() }
              ).trim();
              paths = diffOutput
                ? diffOutput.split('\n')
                    .filter(f => SOURCE_EXTENSIONS.has(path.extname(f)))
                    .map(f => path.resolve(f))
                : [];
            } catch {
              console.log(chalk.yellow(`  Warning: git diff failed for ref "${gitSince}", falling back to full scan`));
              paths = walkSourceFiles(targetPath, {
                includeTests: options.includeTests || false,
              });
            }
          } else {
            // Fix #280: Use shared file discovery supporting all languages
            paths = walkSourceFiles(targetPath, {
              includeTests: options.includeTests || false,
            });
          }

          console.log(chalk.gray(`  Found ${paths.length} files to index...\n`));

          const result = await codeAPI.index({
            paths,
            target: targetPath,
            incremental,
            includeTests: options.includeTests || false,
          });

          if (result.success && result.value) {
            const idx = result.value as { filesIndexed: number; nodesCreated: number; edgesCreated: number; duration: number; errors: Array<{ file: string; error: string }>; warnings?: string[]; skipped?: Array<{ path: string; reason: string }> };
            if (format === 'json') {
              out.emit(toJSON(idx), options.output);
            } else {
              console.log(chalk.green(`Indexing complete\n`));
              console.log(chalk.cyan('  Results:'));
              console.log(`    Files indexed: ${chalk.white(idx.filesIndexed)}`);
              console.log(`    Nodes created: ${chalk.white(idx.nodesCreated)}`);
              console.log(`    Edges created: ${chalk.white(idx.edgesCreated)}`);
              console.log(`    Duration: ${chalk.yellow(idx.duration + 'ms')}`);
              if (idx.warnings && idx.warnings.length > 0) {
                console.log(chalk.yellow(`\n  Warnings (${idx.warnings.length}):`));
                for (const w of idx.warnings) {
                  console.log(chalk.yellow(`    ⚠ ${w}`));
                }
              }
              if (idx.errors.length > 0) {
                console.log(chalk.red(`\n  Errors (${idx.errors.length}):`));
                for (const err of idx.errors.slice(0, 5)) {
                  console.log(chalk.red(`    ${err.file}: ${err.error}`));
                }
              }
              if (idx.skipped && idx.skipped.length > 0) {
                console.log(chalk.yellow(`\n  Skipped (${idx.skipped.length}):`));
                for (const s of idx.skipped.slice(0, 5)) {
                  console.log(chalk.yellow(`    ${s.path}: ${s.reason}`));
                }
              }
            }
          } else {
            // #1096: nothing indexed (or indexing failed) is a failed command.
            console.log(chalk.red(`Failed: ${result.error?.message || 'Unknown error'}`));
            return await exitWith(1);
          }

        } else if (action === 'search') {
          if (!target) {
            console.log(chalk.red('Search query required'));
            return await exitWith(1);
          }

          console.log(chalk.blue(`\n Searching for: "${target}"...\n`));

          const result = await codeAPI.search({
            query: target,
            type: 'semantic',
            limit: 10,
          });

          if (result.success && result.value) {
            const search = result.value as { results: Array<{ file: string; line?: number; snippet: string; score: number }>; total: number; searchTime: number; mode?: string; reason?: string };
            if (format === 'json') {
              out.emit(toJSON(search), options.output);
            } else {
              // #1224: say when no embedding model ranked the results.
              if (search.mode === 'lexical-only') {
                console.log(chalk.yellow(`  Text match only (no vector search): ${search.reason}\n`));
              }
              // #1231: some indexed files have no vector and were matched by text.
              if (search.mode === 'partial-vector') {
                console.log(chalk.yellow(`  Partly text match: ${search.reason}\n`));
              }
              console.log(chalk.green(`Found ${search.total} results (${search.searchTime}ms)\n`));

              for (const r of search.results) {
                const filePath = r.file.replace(process.cwd() + '/', '');
                console.log(`  ${chalk.cyan(filePath)}${r.line ? ':' + r.line : ''}`);
                console.log(chalk.gray(`    ${r.snippet.slice(0, 100)}...`));
                console.log(chalk.gray(`    Score: ${(r.score * 100).toFixed(0)}%\n`));
              }
            }
          } else {
            // #1224: a search that could not run (e.g. nothing indexed) is a failed command.
            console.log(chalk.red(`Failed: ${result.error?.message || 'Unknown error'}`));
            return await exitWith(1);
          }

        } else if (action === 'impact') {
          console.log(chalk.blue(`\n Analyzing impact for ${target || 'recent changes'}...\n`));

          const targetPath = path.resolve(target || '.');
          // Fix #280: Use shared file discovery supporting all languages.
          // #1654: the code_impact MCP tool expands its target the same way.
          const changedFiles = expandImpactTarget(targetPath);

          const result = await codeAPI.analyzeImpact({
            changedFiles,
            depth: parsedDepth,
            includeTests: options.includeTests || false,
          });

          if (result.success && result.value) {
            const impact = result.value as {
              directImpact: Array<{ file: string; reason: string; distance: number; riskScore: number }>;
              transitiveImpact: Array<{ file: string; reason: string; distance: number; riskScore: number }>;
              impactedTests: string[];
              riskLevel: string;
              recommendations: string[];
              testCandidates?: Array<{ path: string; reasons: string[] }>;
              testDiscovery?: TestDiscoveryStatus;
              coverage?: { status: string; reason: string };
              dependencyAnalysis?: DependencyAnalysisStatus;
            };

            if (format === 'json') {
              out.emit(toJSON(impact), options.output);
            } else {
              const riskColor = impact.riskLevel === 'high' ? chalk.red : impact.riskLevel === 'medium' ? chalk.yellow : chalk.green;
              // #1665: an incomplete traversal makes the impact lists and risk provisional.
              const traversal = impact.dependencyAnalysis;
              const incomplete = traversal !== undefined && traversal.status !== 'complete';
              console.log(`  Risk Level: ${riskColor(impact.riskLevel)}${incomplete
                ? chalk.yellow(` (provisional; observed ${traversal.observedRiskLevel ?? 'unknown'})`) : ''}`);
              if (traversal) {
                const color = incomplete ? chalk.yellow : chalk.cyan;
                console.log(color(`  Dependency Traversal: ${traversal.summary}`));
                for (const failure of traversal.failures.slice(0, 3)) {
                  console.log(chalk.gray(`    ${failure.phase} read failed: ${failure.path.replace(process.cwd() + '/', '')}: ${failure.error}`));
                }
              }
              console.log('');

              console.log(chalk.cyan(`  Direct Impact (${impact.directImpact.length} files):`));
              for (const file of impact.directImpact.slice(0, 5)) {
                const filePath = file.file.replace(process.cwd() + '/', '');
                console.log(`    ${chalk.white(filePath)}`);
                console.log(chalk.gray(`      Reason: ${file.reason}, Risk: ${(file.riskScore * 100).toFixed(0)}%`));
              }

              if (impact.transitiveImpact.length > 0) {
                console.log(chalk.cyan(`\n  Transitive Impact (${impact.transitiveImpact.length} files):`));
                for (const file of impact.transitiveImpact.slice(0, 5)) {
                  const filePath = file.file.replace(process.cwd() + '/', '');
                  console.log(`    ${chalk.white(filePath)} (distance: ${file.distance})`);
                }
              }

              // #1630: candidates are run suggestions; show why each was picked and
              // keep coverage and discovery status separate from the list.
              if (impact.impactedTests.length > 0) {
                console.log(chalk.cyan(`\n  Candidate Tests (${impact.impactedTests.length}):`));
                const reasonsByPath = new Map((impact.testCandidates ?? []).map((c) => [c.path, c.reasons]));
                for (const test of impact.impactedTests.slice(0, 5)) {
                  const reasons = reasonsByPath.get(test);
                  console.log(`    ${chalk.gray(test)}${reasons?.length ? chalk.gray(` [${reasons.join(', ')}]`) : ''}`);
                }
              }

              if (impact.testDiscovery) {
                // #1654: name where the candidates came from, not only the static status.
                const discoverySummary = impact.testDiscovery.summary
                  ?? describeTestDiscovery(impact.testDiscovery.status, impact.testDiscovery.sources ?? []);
                console.log(chalk.cyan(`\n  Test Discovery: ${discoverySummary}`));
                for (const error of impact.testDiscovery.errors.slice(0, 3)) {
                  console.log(chalk.gray(`    ${error}`));
                }
              }

              if (impact.coverage) {
                console.log(chalk.cyan(`  Coverage: ${impact.coverage.status}`));
              }

              if (impact.recommendations.length > 0) {
                console.log(chalk.cyan('\n  Recommendations:'));
                for (const rec of impact.recommendations) {
                  console.log(chalk.gray(`    - ${rec}`));
                }
              }
            }
          } else {
            console.log(chalk.red(`Failed: ${result.error?.message || 'Unknown error'}`));
            return await exitWith(1);
          }

        } else if (action === 'deps') {
          console.log(chalk.blue(`\n Mapping dependencies for ${target || '.'}...\n`));

          const targetPath = path.resolve(target || '.');
          // Fix #280: Use shared file discovery supporting all languages
          const files = walkSourceFiles(targetPath, { maxDepth: 2 }).slice(0, 50);

          const result = await codeAPI.mapDependencies({
            files,
            direction: 'both',
            depth: parsedDepth,
          });

          if (result.success && result.value) {
            const deps = result.value as {
              nodes: Array<{ id: string; path: string; type: string; inDegree: number; outDegree: number }>;
              edges: Array<{ source: string; target: string; type: string }>;
              cycles: string[][];
              metrics: { totalNodes: number; totalEdges: number; avgDegree: number; maxDepth: number; cyclomaticComplexity: number };
            };

            if (format === 'json') {
              out.emit(toJSON(deps), options.output);
            } else {
              console.log(chalk.cyan('  Dependency Metrics:'));
              console.log(`    Nodes: ${chalk.white(deps.metrics.totalNodes)}`);
              console.log(`    Edges: ${chalk.white(deps.metrics.totalEdges)}`);
              console.log(`    Avg Degree: ${chalk.yellow(deps.metrics.avgDegree.toFixed(2))}`);
              console.log(`    Max Depth: ${chalk.yellow(deps.metrics.maxDepth)}`);
              console.log(`    Cyclomatic Complexity: ${chalk.yellow(deps.metrics.cyclomaticComplexity)}`);

              if (deps.cycles.length > 0) {
                console.log(chalk.red(`\n  Circular Dependencies (${deps.cycles.length}):`));
                for (const cycle of deps.cycles.slice(0, 3)) {
                  console.log(chalk.red(`    ${cycle.join(' -> ')}`));
                }
              }

              console.log(chalk.cyan(`\n  Top Dependencies (by connections):`));
              const sortedNodes = [...deps.nodes].sort((a, b) => (b.inDegree + b.outDegree) - (a.inDegree + a.outDegree));
              for (const node of sortedNodes.slice(0, 8)) {
                const filePath = node.path.replace(process.cwd() + '/', '');
                console.log(`    ${chalk.white(filePath)}`);
                console.log(chalk.gray(`      In: ${node.inDegree}, Out: ${node.outDegree}, Type: ${node.type}`));
              }
            }
          } else {
            console.log(chalk.red(`Failed: ${result.error?.message || 'Unknown error'}`));
            return await exitWith(1);
          }

        } else if (action === 'complexity') {
          console.log(chalk.blue(`\n Analyzing complexity for ${target || '.'}...\n`));

          const targetPath = path.resolve(target || '.');
          const files = walkSourceFiles(targetPath, {
            includeTests: options.includeTests || false,
            maxDepth: 3,
          }).slice(0, 50);

          if (files.length === 0) {
            // #1704: the same honest no-data document as `aqe coverage -F json`.
            if (format === 'json') out.emit(toJSON(complexityNoSourcesDocument(targetPath)), options.output);
            else console.log(chalk.yellow('  No source files found'));
            return await cleanupAndExit(0);
          }

          const fs = await import('fs');
          const analyzer = typeof codeAPI.getSemanticAnalyzer === 'function'
            ? codeAPI.getSemanticAnalyzer()
            : null;

          if (!analyzer) {
            console.log(chalk.red('Semantic analyzer not available — ensure fleet is initialized'));
            return await exitWith(1);
          }

          interface FileComplexity {
            file: string;
            cyclomatic: number;
            cognitive: number;
            halstead: { vocabulary: number; length: number; difficulty: number; effort: number; time: number; bugs: number };
            suggestions: string[];
          }

          // Analyze files in batches of 8 for concurrency
          const BATCH_SIZE = 8;
          const results: FileComplexity[] = [];
          for (let i = 0; i < files.length; i += BATCH_SIZE) {
            const batch = files.slice(i, i + BATCH_SIZE);
            const batchResults = await Promise.all(
              batch.map(async (file) => {
                try {
                  const content = fs.readFileSync(file, 'utf-8');
                  const analysisResult = await analyzer.analyze(content);
                  if (analysisResult.success && analysisResult.value) {
                    const a = analysisResult.value;
                    return {
                      file,
                      cyclomatic: a.complexity.cyclomatic,
                      cognitive: a.complexity.cognitive,
                      halstead: a.complexity.halstead,
                      suggestions: a.suggestions,
                    } as FileComplexity;
                  }
                } catch {
                  // Skip files that can't be read/analyzed
                }
                return null;
              })
            );
            for (const r of batchResults) {
              if (r) results.push(r);
            }
          }

          // Sort by cyclomatic complexity descending
          results.sort((a, b) => b.cyclomatic - a.cyclomatic);

          // Compute aggregates
          const totalCyclomatic = results.reduce((s, r) => s + r.cyclomatic, 0);
          const avgCyclomatic = results.length > 0 ? totalCyclomatic / results.length : 0;
          const maxCyclomatic = results.length > 0 ? results[0].cyclomatic : 0;
          const totalBugs = results.reduce((s, r) => s + r.halstead.bugs, 0);
          const highComplexity = results.filter(r => r.cyclomatic > 10).length;

          if (format === 'json') {
            out.emit(toJSON({
              filesAnalyzed: results.length,
              aggregate: {
                totalCyclomatic,
                avgCyclomatic: Math.round(avgCyclomatic * 100) / 100,
                maxCyclomatic,
                estimatedBugs: Math.round(totalBugs * 1000) / 1000,
                highComplexityFiles: highComplexity,
              },
              files: results,
            }), options.output);
          } else {
            console.log(chalk.cyan('  Aggregate Metrics:'));
            console.log(`    Files analyzed:       ${chalk.white(results.length)}`);
            console.log(`    Avg cyclomatic:       ${chalk.yellow(avgCyclomatic.toFixed(2))}`);
            console.log(`    Max cyclomatic:       ${maxCyclomatic > 20 ? chalk.red(maxCyclomatic) : maxCyclomatic > 10 ? chalk.yellow(maxCyclomatic) : chalk.green(maxCyclomatic)}`);
            console.log(`    Estimated bugs:       ${chalk.yellow(totalBugs.toFixed(3))}`);
            console.log(`    High complexity (>10): ${highComplexity > 0 ? chalk.red(highComplexity) : chalk.green(highComplexity)}`);

            // Show top hotspots
            const hotspots = results.filter(r => r.cyclomatic > 5).slice(0, 10);
            if (hotspots.length > 0) {
              console.log(chalk.cyan('\n  Complexity Hotspots:'));
              for (const h of hotspots) {
                const filePath = h.file.replace(process.cwd() + '/', '');
                const cyclColor = h.cyclomatic > 20 ? chalk.red : h.cyclomatic > 10 ? chalk.yellow : chalk.white;
                console.log(`    ${chalk.white(filePath)}`);
                console.log(chalk.gray(`      Cyclomatic: ${cyclColor(h.cyclomatic)}  Cognitive: ${h.cognitive}  Halstead bugs: ${h.halstead.bugs}`));
                if (h.suggestions.length > 0) {
                  console.log(chalk.gray(`      Suggestion: ${h.suggestions[0]}`));
                }
              }
            }

            if (highComplexity === 0) {
              console.log(chalk.green('\n  All files within acceptable complexity thresholds'));
            }
          }

        } else if (action === 'c4') {
          const targetPath = path.resolve(target || '.');
          const level = String(options.level || 'all').toLowerCase();
          const validLevels = ['context', 'container', 'component', 'all'];
          if (!validLevels.includes(level)) {
            console.log(chalk.red(`Invalid --level: "${level}" (must be ${validLevels.join('|')})`));
            return await exitWith(1);
          }

          if (typeof codeAPI.getCoordinator !== 'function' || !codeAPI.getCoordinator()) {
            console.log(chalk.red('C4 generation not available — ensure the fleet is initialized'));
            return await exitWith(1);
          }

          console.log(chalk.blue(`\n Generating C4 diagrams for ${targetPath} (level: ${level})...\n`));

          const want = (l: string) => level === 'all' || level === l;
          const result = await codeAPI.getCoordinator()!.generateC4Diagrams(targetPath, {
            includeContext: want('context'),
            includeContainer: want('container'),
            includeComponent: want('component'),
            includeDependency: level === 'all',
            analyzeComponents: true,
            detectExternalSystems: true,
            analyzeCoupling: true,
          });

          if (!result.success || !result.value) {
            console.log(chalk.red(`Failed: ${result.error?.message || 'Unknown error'}`));
            return await exitWith(1);
          }

          const c4 = result.value;
          const confidence = c4.metadata.analysisMetadata?.confidence;

          if (format === 'json') {
            out.emit(toJSON(c4), options.output);
          } else {
            // Build the Markdown (fenced mermaid blocks) — copy-paste into GitHub/IDE.
            const blocks: string[] = [];
            const add = (titleLevel: string, code?: string) => {
              if (code) blocks.push(`### C4 ${titleLevel}\n\n\`\`\`mermaid\n${code.trim()}\n\`\`\``);
            };
            add('Context', c4.diagrams.context);
            add('Container', c4.diagrams.container);
            add('Component', c4.diagrams.component);
            if (c4.diagrams.dependency) blocks.push(`### Dependency Graph\n\n\`\`\`mermaid\n${c4.diagrams.dependency.trim()}\n\`\`\``);
            const markdown = `# C4 Architecture — ${c4.metadata.projectName}\n\n${blocks.join('\n\n')}\n`;

            if (options.output) {
              out.emit(markdown, options.output);
            } else {
              console.log(markdown);
            }

            // Confidence banner (ADR-112 quality gate) — always to stderr-style console.
            if (confidence) {
              const color = confidence.level === 'high' ? chalk.green : confidence.level === 'medium' ? chalk.yellow : chalk.red;
              console.log(color(`Confidence: ${confidence.level.toUpperCase()} (${(confidence.score * 100).toFixed(0)}%)`));
              if (confidence.level !== 'high') {
                for (const reason of confidence.reasons) {
                  console.log(chalk.gray(`  - ${reason}`));
                }
              }
            }

            // Architecture analysis (coupling/cycles).
            const coupling = c4.couplingAnalysis ?? [];
            const circular = coupling.filter((c) => c.isCircular);
            console.log(chalk.cyan(`\n  Components: ${chalk.white(c4.components.length)}  External systems: ${chalk.white(c4.externalSystems.length)}  Relationships: ${chalk.white(c4.relationships.length)}`));
            if (circular.length > 0) {
              console.log(chalk.red(`  Circular dependencies: ${circular.length}`));
              for (const c of circular.slice(0, 3)) console.log(chalk.red(`    ${c.moduleA} <-> ${c.moduleB}`));
            }
          }

        } else {
          console.log(chalk.gray('  Available: index, search, impact, deps, complexity, c4\n'));
          console.log(chalk.red(`\nUnknown action: ${action}`));
          await exitWith(1);
        }

        if (!out.emitted) console.log('');
        await cleanupAndExit(0);

      } catch (error) {
        console.error(chalk.red('\nFailed:'), error);
        if (format === 'json' && !out.emitted) {
          out.emit(toJSON({ success: false, error: error instanceof Error ? error.message : String(error) }), options.output);
        }
        await cleanupAndExit(1);
      } finally {
        out.restore();
      }
    });

  return codeCmd;
}
