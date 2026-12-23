/**
 * Agentic QE v3 - Stats Hooks (stats, list, emit, learn, search)
 * ADR-021: QE ReasoningBank for Pattern Learning
 *
 * Handles pattern management and statistics subcommands.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { QE_HOOK_EVENTS } from '../../../learning/qe-hooks.js';
import type { QEDomain } from '../../../learning/qe-patterns.js';
import { safeJsonParse } from '../../../shared/safe-json.js';
import { committedPendingIndexPatternId } from '../../../learning/pattern-mutation-error.js';
import { formatLearningOutcomes, formatPatternSuccessRate } from '../../../learning/usage-outcome.js';
import { redactEndpoint } from '../../../learning/embedder-endpoint-client.js';
import { requireInitializedProject } from '../../helpers/require-initialized.js';
import {
  getHooksSystem,
  printJson,
  printSuccess,
  printError,
} from './hooks-shared.js';

/**
 * How a learned pattern reached vector search, by cause (#981, review N1).
 * - `indexed`: stored with its vector in the active index.
 * - `sqlite`: an embedder produced the vector and SQLite holds it (vector
 *   search uses it now); only the ANN index (patterns.rvf) was not open in
 *   this process. It is ingested automatically the next time the index opens.
 * - `pending`: no vector (no embedding runtime, or #1204: the configured
 *   embedder failed); text search only until an embedder works and
 *   `aqe learning backfill-embeddings` runs.
 */
export function describeVectorIndexState(
  pattern: { embedding?: ArrayLike<number> },
  indexUnavailableCause?: string,
  embedderFailure?: string | null,
): { vectorIndex: 'indexed' | 'sqlite' | 'pending'; notice?: string } {
  const hasVector = Boolean(pattern.embedding && pattern.embedding.length > 0);
  if (!hasVector && embedderFailure) {
    const endpoint = process.env.AQE_EMBEDDER_ENDPOINT;
    const embedder = endpoint
      ? `the configured embedding endpoint (AQE_EMBEDDER_ENDPOINT=${redactEndpoint(endpoint)})`
      : 'the embedder';
    // The embedder's own wording says "transformer" for the endpoint path too.
    const reason = endpoint
      ? embedderFailure.replace(/^(Transformer initialization previously failed|Failed to initialize transformer model): /, '')
      : embedderFailure;
    return {
      vectorIndex: 'pending',
      notice:
        `Pattern stored in SQLite without a vector: ${embedder} failed: ${reason}. ` +
        'Text search finds it now. Once the embedder works again, run ' +
        '`aqe learning backfill-embeddings` to enable semantic search for it.',
    };
  }
  if (!hasVector) {
    return {
      vectorIndex: 'pending',
      notice:
        'Pattern stored in SQLite without a vector (no embedding runtime is available). ' +
        'Text search finds it now. Set AQE_EMBEDDER_ENDPOINT or install @huggingface/transformers, then run ' +
        '`aqe learning backfill-embeddings` to enable semantic search for it.',
    };
  }
  if (indexUnavailableCause) {
    return {
      vectorIndex: 'sqlite',
      notice:
        'Pattern stored; its vector is stored in SQLite and vector search can use it now. ' +
        `The ANN index (patterns.rvf) was not open in this process (${indexUnavailableCause}); ` +
        'the vector is added to it automatically the next time the index opens.',
    };
  }
  return { vectorIndex: 'indexed' };
}

/**
 * Register stats, list, emit, learn, and search subcommands on the hooks command.
 */
export function registerStatsHooks(hooks: Command): void {
  // -------------------------------------------------------------------------
  // stats: Get hooks system statistics
  // -------------------------------------------------------------------------
  hooks
    .command('stats')
    .description('Display hooks system statistics')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      // #1498: opening the hooks system creates a store; stats only read one.
      if (!requireInitializedProject({ json: options.json })) return;
      try {
        const { reasoningBank } = await getHooksSystem();
        const stats = await reasoningBank.getStats();

        if (options.json) {
          printJson(stats);
        } else {
          console.log(chalk.bold('\n📊 Hooks System Statistics\n'));

          console.log(chalk.bold('Patterns:'));
          console.log(`  Total: ${chalk.cyan(stats.totalPatterns)}`);
          console.log(`  Short-term: ${stats.patternStoreStats.byTier.shortTerm}`);
          console.log(`  Long-term: ${stats.patternStoreStats.byTier.longTerm}`);

          console.log(chalk.bold('\nBy Domain:'));
          for (const [domain, count] of Object.entries(stats.byDomain)) {
            if (count > 0) {
              console.log(`  ${domain}: ${count}`);
            }
          }

          console.log(chalk.bold('\nRouting:'));
          console.log(`  Requests: ${stats.routingRequests}`);
          console.log(`  Avg Confidence: ${(stats.avgRoutingConfidence * 100).toFixed(1)}%`);

          console.log(chalk.bold('\nLearning:'));
          console.log(`  Outcomes: ${formatLearningOutcomes(stats)}`);
          console.log(`  Success Rate: ${formatPatternSuccessRate(stats)}`);

          console.log(chalk.bold('\nSearch Performance:'));
          console.log(`  Operations: ${stats.patternStoreStats.searchOperations}`);
          console.log(
            `  Avg Latency: ${stats.patternStoreStats.avgSearchLatencyMs.toFixed(2)}ms`
          );
          console.log(
            `  HNSW Native: ${stats.patternStoreStats.hnswStats.nativeAvailable ? '✓' : '✗'}`
          );
        }
      } catch (error) {
        printError(`stats failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });

  // -------------------------------------------------------------------------
  // list: List registered hook events
  // -------------------------------------------------------------------------
  hooks
    .command('list')
    .description('List all registered QE hook events')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      if (!requireInitializedProject({ json: options.json })) return;
      try {
        const { hookRegistry } = await getHooksSystem();
        const events = hookRegistry.getRegisteredEvents();

        if (options.json) {
          printJson({
            events,
            totalEvents: Object.keys(QE_HOOK_EVENTS).length,
            registeredEvents: events.length,
          });
        } else {
          console.log(chalk.bold('\n📋 Registered QE Hook Events\n'));

          console.log(chalk.bold('All Available Events:'));
          for (const [name, event] of Object.entries(QE_HOOK_EVENTS)) {
            const isRegistered = events.includes(event);
            const status = isRegistered ? chalk.green('✓') : chalk.dim('○');
            console.log(`  ${status} ${name}: ${chalk.dim(event)}`);
          }

          console.log(
            chalk.dim(`\nRegistered: ${events.length}/${Object.keys(QE_HOOK_EVENTS).length}`)
          );
        }
      } catch (error) {
        printError(`list failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });

  // -------------------------------------------------------------------------
  // emit: Emit a hook event (for testing/integration)
  // -------------------------------------------------------------------------
  hooks
    .command('emit')
    .description('Emit a QE hook event')
    .requiredOption('-e, --event <name>', 'Event name (e.g., qe:pattern-applied)')
    .option('-d, --data <json>', 'Event data as JSON', '{}')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const { hookRegistry } = await getHooksSystem();

        let data: Record<string, unknown>;
        try {
          data = safeJsonParse<Record<string, unknown>>(options.data);
        } catch {
          throw new Error(`Invalid JSON data: ${options.data}`);
        }

        const results = await hookRegistry.emit(options.event, data);

        if (options.json) {
          printJson({
            event: options.event,
            results,
          });
        } else {
          console.log(chalk.bold('\n📡 Hook Event Emitted'));
          console.log(chalk.dim(`  Event: ${options.event}`));
          console.log(chalk.dim(`  Handlers: ${results.length}`));

          results.forEach((result, i) => {
            const status = result.success ? chalk.green('✓') : chalk.red('✗');
            console.log(`  ${status} Handler ${i + 1}: ${result.success ? 'success' : result.error}`);
            if (result.patternsLearned) {
              console.log(chalk.green(`    Patterns learned: ${result.patternsLearned}`));
            }
          });
        }
      } catch (error) {
        printError(`emit failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });

  // -------------------------------------------------------------------------
  // learn: Store a new pattern for learning
  // -------------------------------------------------------------------------
  hooks
    .command('learn')
    .description('Store a new pattern in the reasoning bank')
    .requiredOption('-n, --name <name>', 'Pattern name')
    .requiredOption('-d, --description <desc>', 'Pattern description')
    .option('-t, --type <type>', 'Pattern type', 'test-template')
    .option('--domain <domain>', 'QE domain')
    .option('--tags <tags...>', 'Pattern tags')
    .option('--json', 'Output as JSON')
    .option('--curate', 'Vouch for this pattern: test generation applies it without a measured success. '
      + 'Without it, the pattern is stored but not applied until its tests have a measured, passing run.')
    .action(async (options) => {
      try {
        const { reasoningBank } = await getHooksSystem();

        const result = await reasoningBank.storePattern({
          patternType: options.type,
          name: options.name,
          description: options.description,
          template: {
            type: 'prompt',
            content: options.description,
            variables: [],
          },
          // #1388: agent prompts run `hooks learn` as an automatic step, so only
          // --curate (a person vouching for it) marks the pattern curated.
          context: {
            tags: options.tags || [],
            ...(options.curate === true ? { curation: 'user-store' as const } : {}),
          },
        });

        // #981: COMMITTED_PENDING_INDEX means the authoritative SQLite row was
        // written and only the derived vector index is unavailable (e.g. no
        // embedding runtime). That is a stored pattern, not a failure.
        let pattern = result.success ? result.value : null;
        let indexCause: string | undefined;
        if (!result.success) {
          const committedId = committedPendingIndexPatternId(result.error);
          if (!committedId) {
            throw new Error(result.error.message);
          }
          pattern = await reasoningBank.getPattern(committedId);
          if (!pattern) {
            throw new Error(result.error.message);
          }
          const cause = (result.error as { cause?: unknown }).cause;
          indexCause = cause instanceof Error ? cause.message : 'the vector index is unavailable';
        }
        if (!pattern) {
          throw new Error('learn failed: no pattern returned');
        }
        const { vectorIndex, notice: pendingWarning } = describeVectorIndexState(
          pattern, indexCause, reasoningBank.getEmbedderFailure());

        if (options.json) {
          printJson({
            success: true,
            pattern: {
              id: pattern.id,
              name: pattern.name,
              type: pattern.patternType,
              domain: pattern.qeDomain,
            },
            vectorIndex,
            ...(pendingWarning ? { warning: pendingWarning } : {}),
          });
        } else {
          printSuccess(`Pattern stored: ${pattern.name}`);
          console.log(chalk.dim(`  ID: ${pattern.id}`));
          console.log(chalk.dim(`  Domain: ${pattern.qeDomain}`));
          console.log(chalk.dim(`  Tier: ${pattern.tier}`));
          if (pendingWarning) {
            console.log(chalk.yellow(`  ${vectorIndex === 'pending' ? 'Vector index pending' : 'Vector index'}: ${pendingWarning}`));
          }
        }
      } catch (error) {
        printError(`learn failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });

  // -------------------------------------------------------------------------
  // search: Search for patterns
  // -------------------------------------------------------------------------
  hooks
    .command('search')
    .description('Search for patterns in the reasoning bank')
    .requiredOption('-q, --query <query>', 'Search query')
    .option('-l, --limit <n>', 'Maximum results', '10')
    .option('-d, --domain <domain>', 'Filter by domain')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      if (!requireInitializedProject({ json: options.json })) return;
      try {
        const { reasoningBank } = await getHooksSystem();

        const result = await reasoningBank.searchPatterns(options.query, {
          limit: parseInt(options.limit, 10),
          domain: options.domain as QEDomain,
        });

        if (!result.success) {
          throw new Error(result.error.message);
        }

        const patterns = result.value;

        if (options.json) {
          printJson({
            query: options.query,
            total: patterns.length,
            patterns: patterns.map((p) => ({
              id: p.pattern.id,
              name: p.pattern.name,
              score: p.score,
              domain: p.pattern.qeDomain,
              matchType: p.matchType,
            })),
          });
        } else {
          console.log(chalk.bold(`\n🔍 Search Results for "${options.query}"\n`));

          if (patterns.length === 0) {
            console.log(chalk.dim('  No patterns found'));
          } else {
            patterns.forEach((p, i) => {
              console.log(
                `${chalk.cyan(`${i + 1}.`)} ${p.pattern.name} ${chalk.dim(`(${(p.score * 100).toFixed(1)}%)`)}`
              );
              console.log(chalk.dim(`   Domain: ${p.pattern.qeDomain}`));
              console.log(chalk.dim(`   Match: ${p.matchType}`));
              console.log(chalk.dim(`   ID: ${p.pattern.id}`));
              console.log();
            });
          }

          console.log(chalk.dim(`Found ${patterns.length} pattern(s)`));
        }
      } catch (error) {
        printError(`search failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}
