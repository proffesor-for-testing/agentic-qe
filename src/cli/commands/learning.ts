#!/usr/bin/env node

/**
 * Agentic QE v3 - Learning Commands
 * ADR-021: Standalone Learning System (No claude-flow dependency)
 *
 * Provides CLI commands for the AQE self-learning system:
 * - Pattern consolidation and promotion
 * - Learning statistics and metrics
 * - Pattern export/import for sharing
 * - Background learning worker management
 */

import { Command } from 'commander';
import chalk from 'chalk';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { findProjectRoot } from '../../kernel/unified-memory.js';
import { existsSync, writeFileSync, readFileSync, copyFileSync, renameSync } from 'node:fs';
import { safeJsonParse } from '../../shared/safe-json.js';
import { stat, unlink } from 'node:fs/promises';
import type { QEDomain, QEPatternType, QEPatternTemplate, QEPatternContext } from '../../learning/qe-patterns.js';
import { countCuratedInFile, curationSummary, exportContext, importContext, selectMeasuredSuccessIds } from '../../learning/curated-patterns.js';
import { selectRevokedIds } from '../../learning/curation-revocation.js';
import { QE_DOMAIN_LIST } from '../../learning/qe-patterns.js';
import { readImportTargets, readPatternsReadOnly, type ImportTarget, type ImportTargets } from './learning-export-read.js';
import {
  createLearningMetricsTracker,
} from '../../learning/metrics-tracker.js';
import {
  createRegretTracker,
  type GrowthRate,
} from '../../learning/regret-tracker.js';
import { openDatabase } from '../../shared/safe-db.js';
import { requireInitializedProject } from '../helpers/require-initialized.js';
import { backupLearningDatabase, restoreLearningDatabase } from './learning-snapshot.js';
import { registerPruneCommand } from './learning-prune.js';
import { curationCountsAt, formatCurationCounts, registerUnmarkCommand } from './learning-curation.js';
import { describeDreamRetention } from '../../learning/learning-retention.js';
import { stripUnsafeText } from '../../shared/security/untrusted-text.js';
import { createSQLitePatternStore } from '../../learning/sqlite-persistence.js';
import { getActiveEmbeddingSpaceIdentity } from '../../learning/real-embeddings.js';
import { inspectEmbeddingSpaceRows } from '../../learning/embedding-space.js';
import { committedPendingIndexPatternId } from '../../learning/pattern-mutation-error.js';
import { cleanImportedPatterns, printCleaningSummary } from './learning-import-clean.js';
import { formatLearningOutcomes, formatPatternSuccessRate } from '../../learning/usage-outcome.js';
import { OBSERVED_ROUTING_OUTCOME_SQL } from '../../routing/routing-outcomes-migration.js';
import { OBSERVED_EXPERIENCE_SQL, observedTrajectorySql } from '../../learning/hook-outcome-provenance.js';

// Extracted helpers
import {
  initializeLearningSystem,
  printJson,
  printSuccess,
  printError,
  printInfo,
  displayDashboard,
  getDbPath,
  compressFile,
  decompressFile,
  verifyDatabaseIntegrity,
  getSchemaVersion,
  padRight,
  EXPORT_FORMAT_VERSION,
  DOMAIN_MAPPING,
  PATTERN_TYPE_MAPPING,
  type LearningExportData,
} from './learning-helpers.js';

// ============================================================================
// Learning Command
// ============================================================================

/**
 * Create the learning command with all subcommands
 */
export function createLearningCommand(): Command {
  const learning = new Command('learning')
    .description('AQE self-learning system management (standalone, no claude-flow required)')
    .addHelpText('after', `
Examples:
  # Check learning system status
  aqe learning stats

  # Consolidate patterns (promote successful patterns to long-term memory)
  aqe learning consolidate

  # Export learned patterns for sharing
  aqe learning export --output patterns.json

  # Import patterns from another project
  aqe learning import --input patterns.json

  # Run background learning consolidation
  aqe learning daemon --interval 3600
    `);

  // Register all subcommands
  registerStatsCommand(learning);
  registerConsolidateCommand(learning);
  registerExportCommand(learning);
  registerImportCommand(learning);
  registerResetCommand(learning);
  registerExtractCommand(learning);
  registerDashboardCommand(learning);
  registerInfoCommand(learning);
  registerBackupCommand(learning);
  registerRestoreCommand(learning);
  registerVerifyCommand(learning);
  registerExportFullCommand(learning);
  registerImportMergeCommand(learning);
  registerDreamCommand(learning);
  registerBackfillEmbeddingsCommand(learning);
  registerEmbeddingHealthCommand(learning);
  registerRepairCommand(learning);
  registerHealthCommand(learning);
  registerLoopHealthCommand(learning);
  registerPruneCommand(learning);
  registerUnmarkCommand(learning);

  return learning;
}

// ============================================================================
// Subcommand: embedding-health (#633)
// ============================================================================

function registerEmbeddingHealthCommand(learning: Command): void {
  learning
    .command('embedding-health')
    .description('Display active and stored embedding-space provenance')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const dbPath = path.join(findProjectRoot(), '.agentic-qe', 'memory.db');
      if (!existsSync(dbPath)) {
        throw new Error('Database not found. Run "aqe init --auto" first.');
      }
      const db = openDatabase(dbPath, { readonly: true });
      try {
        const table = db.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='qe_pattern_embeddings'",
        ).get();
        const hasSpaceId = table
          ? (db.prepare("PRAGMA table_info('qe_pattern_embeddings')").all() as Array<{ name: string }>)
              .some((column) => column.name === 'space_id')
          : false;
        const rows = table
          ? db.prepare(
              `SELECT ${hasSpaceId ? 'space_id' : 'NULL'} AS spaceId FROM qe_pattern_embeddings`,
            ).all() as Array<{ spaceId: string | null }>
          : [];
        const diagnostics = inspectEmbeddingSpaceRows(
          rows,
          getActiveEmbeddingSpaceIdentity()?.spaceId ?? null,
        );

        if (options.json) {
          printJson(diagnostics);
          return;
        }
        console.log(chalk.bold('\nEmbedding Space Health\n'));
        console.log(`  Status: ${diagnostics.status}`);
        console.log(`  Active space: ${diagnostics.activeSpaceId ?? '(runtime not initialized)'}`);
        console.log(`  Stored spaces: ${diagnostics.storedSpaceIds.join(', ') || '(none)'}`);
        console.log(`  Verified vectors: ${diagnostics.verifiedVectors}`);
        console.log(`  Mismatched vectors: ${diagnostics.mismatchedVectors}`);
        console.log(`  Unverified vectors: ${diagnostics.unverifiedVectors}\n`);
      } finally {
        db.close();
      }
    });
}

// ============================================================================
// Subcommand: backfill-embeddings
// ============================================================================

function registerBackfillEmbeddingsCommand(learning: Command): void {
  learning
    .command('backfill-embeddings')
    .description('Generate embeddings for learned patterns that are missing vectors')
    .option('-b, --batch-size <n>', 'Patterns per embedding batch', '32')
    .option('--dry-run', 'Report missing embeddings without writing')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const batchSize = Number(options.batchSize);
      if (!Number.isInteger(batchSize) || batchSize <= 0) {
        throw new Error('batch size must be a positive integer');
      }

      const store = createSQLitePatternStore();
      try {
        await store.initialize();
        const before = store.getGhostPatternCount();

        if (options.dryRun) {
          if (options.json) {
            printJson({ dryRun: true, batchSize, ...before });
          } else {
            console.log(chalk.bold('\nPattern Embedding Backfill (dry run)\n'));
            console.log(`  Patterns: ${before.total}`);
            console.log(`  Missing embeddings: ${before.withoutEmbeddings}`);
            if (before.sampleGhostIds.length > 0) {
              console.log(`  Sample IDs: ${before.sampleGhostIds.join(', ')}`);
            }
            console.log('');
          }
          return;
        }

        const result = await store.backfillEmbeddings(batchSize);
        const after = store.getGhostPatternCount();
        // #981 review B2: backfill writes SQLite vectors only. Opening the
        // reasoning bank reconciles the RVF index with them (ingesting just
        // the ids it is missing), so backfilled patterns reach vector search
        // even when patterns.rvf already held other vectors.
        let rvfIndex: { ingested: number; missing: number; capped: boolean } | { skipped: string } =
          { skipped: 'vector index unavailable' };
        if (result.processed > 0) {
          try {
            const reasoningBank = await initializeLearningSystem();
            const reconciled = reasoningBank.getLastVectorReconcile() ?? reasoningBank.reconcileVectorIndex();
            if (reconciled) {
              rvfIndex = { ingested: reconciled.ingested, missing: reconciled.missing, capped: reconciled.capped };
            }
          } catch (error) {
            rvfIndex = { skipped: error instanceof Error ? error.message : String(error) };
          }
        }
        const output = {
          ...result,
          batchSize,
          missingBefore: before.withoutEmbeddings,
          missingAfter: after.withoutEmbeddings,
          rvfIndex,
        };

        if (options.json) {
          printJson(output);
        } else {
          printSuccess('Pattern embedding backfill complete.');
          console.log(`  Processed: ${result.processed}`);
          console.log(`  Skipped: ${result.skipped}`);
          console.log(`  Errors: ${result.errors}`);
          console.log(`  Remaining missing: ${after.withoutEmbeddings}`);
          console.log(`  Method: ${result.method}`);
          console.log('ingested' in rvfIndex
            ? `  Vector index (RVF): ingested ${rvfIndex.ingested} of ${rvfIndex.missing} missing${rvfIndex.capped ? ' (capped; rerun to continue)' : ''}`
            : `  Vector index (RVF): not updated (${rvfIndex.skipped})`);
          console.log('');
        }
      } catch (error) {
        printError(`backfill-embeddings failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      } finally {
        store.close();
      }
    });
}

// ============================================================================
// Subcommand: stats
// ============================================================================

function registerStatsCommand(learning: Command): void {
  learning
    .command('stats')
    .description('Display learning system statistics')
    .option('--json', 'Output as JSON')
    .option('--detailed', 'Show detailed breakdown')
    .action(async (options) => {
      // #1498: opening the learning system creates a store; stats only read one.
      if (!requireInitializedProject({ json: options.json })) return;
      try {
        const reasoningBank = await initializeLearningSystem();
        const stats = await reasoningBank.getStats();
        // #1426: curated patterns stay visible after import, with their origin.
        const curation = curationCountsAt(getDbPath());

        if (options.json) {
          printJson({ ...stats, curation });
        } else {
          console.log(chalk.bold('\n📊 AQE Learning System Statistics\n'));
          console.log(chalk.bold('Patterns:'));
          console.log(`  Total: ${chalk.cyan(stats.totalPatterns)}`);
          console.log(`  Short-term: ${stats.patternStoreStats.byTier.shortTerm}`);
          console.log(`  Long-term: ${stats.patternStoreStats.byTier.longTerm}`);
          console.log(`  Avg Confidence: ${(stats.patternStoreStats.avgConfidence * 100).toFixed(1)}%`);
          console.log(`  Avg Quality: ${(stats.patternStoreStats.avgQualityScore * 100).toFixed(1)}%`);
          console.log(`  Curated: ${formatCurationCounts(curation)}`);

          console.log(chalk.bold('\nBy Domain:'));
          const domainsWithPatterns = Object.entries(stats.byDomain)
            .filter(([_, count]) => count > 0)
            .sort((a, b) => b[1] - a[1]);

          if (domainsWithPatterns.length === 0) {
            console.log(chalk.dim('  No patterns yet'));
          } else {
            for (const [domain, count] of domainsWithPatterns) {
              console.log(`  ${domain}: ${count}`);
            }
          }

          console.log(chalk.bold('\nLearning:'));
          console.log(`  Routing Requests: ${stats.routingRequests}`);
          console.log(`  Avg Routing Confidence: ${(stats.avgRoutingConfidence * 100).toFixed(1)}%`);
          console.log(`  Learning Outcomes: ${formatLearningOutcomes(stats)}`);
          console.log(`  Pattern Success Rate: ${formatPatternSuccessRate(stats)}`);

          console.log(chalk.bold('\nSearch Performance:'));
          console.log(`  Operations: ${stats.patternStoreStats.searchOperations}`);
          console.log(`  Avg Latency: ${stats.patternStoreStats.avgSearchLatencyMs.toFixed(2)}ms`);
          console.log(`  HNSW Native: ${stats.patternStoreStats.hnswStats.nativeAvailable ? chalk.green('✓') : chalk.dim('○')}`);
          console.log(`  Vector Count: ${stats.patternStoreStats.hnswStats.vectorCount}`);

          const asymmetricStats = stats.asymmetricLearning;
          if (asymmetricStats) {
            console.log(chalk.bold('\nAsymmetric Learning (ADR-061):'));
            console.log(`  Failure Penalty Ratio: ${asymmetricStats.failurePenaltyRatio || '10:1'}`);
            console.log(`  Quarantined Patterns: ${asymmetricStats.quarantinedPatterns || 0}`);
            console.log(`  Rehabilitated: ${asymmetricStats.rehabilitatedPatterns || 0}`);
            console.log(`  Avg Confidence Delta: ${((asymmetricStats.avgConfidenceDelta || 0) * 100).toFixed(1)}%`);
          }

          if (options.detailed) {
            console.log(chalk.bold('\nBy Pattern Type:'));
            for (const [type, count] of Object.entries(stats.patternStoreStats.byType)) {
              if (count > 0) console.log(`  ${type}: ${count}`);
            }
          }
          console.log('');
        }
        return;
      } catch (error) {
        printError(`stats failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: consolidate
// ============================================================================

function registerConsolidateCommand(learning: Command): void {
  learning
    .command('consolidate')
    .description('Consolidate patterns - promote successful patterns to long-term memory')
    .option('--dry-run', 'Show what would be promoted without making changes')
    .option('--threshold <n>', 'Minimum successful uses for promotion', '3')
    .option('--success-rate <n>', 'Minimum success rate for promotion (0-1)', '0.7')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const reasoningBank = await initializeLearningSystem();
        const threshold = Number(options.threshold);
        const successRateMin = Number(options.successRate);
        const confidenceMin = 0.6;
        if (!Number.isInteger(threshold) || threshold < 1) {
          throw new Error('threshold must be a positive integer');
        }
        if (!Number.isFinite(successRateMin) || successRateMin < 0 || successRateMin > 1) {
          throw new Error('success rate must be between 0 and 1');
        }

        const eligiblePatterns: Array<{
          id: string; name: string; domain: string;
          successfulUses: number; successRate: number; currentTier: string;
        }> = [];

        const searchResult = await reasoningBank.searchPatterns('', { limit: 1000 });
        if (!searchResult.success) throw new Error(searchResult.error.message);
        for (const match of searchResult.value) {
          const pattern = match.pattern;
          if (
            pattern.tier === 'short-term' &&
            pattern.successfulUses >= threshold &&
            pattern.successRate >= successRateMin &&
            pattern.confidence >= confidenceMin
          ) {
            eligiblePatterns.push({
              // #1621: stored pattern text is printed; strip unsafe characters.
              id: pattern.id, name: stripUnsafeText(pattern.name), domain: pattern.qeDomain,
              successfulUses: pattern.successfulUses, successRate: pattern.successRate, currentTier: pattern.tier,
            });
          }
        }

        let promotedCount = 0;
        const failures: Array<{ id: string; error: string }> = [];
        if (!options.dryRun) {
          for (const pattern of eligiblePatterns) {
            const result = await reasoningBank.promotePattern(pattern.id);
            if (result.success) promotedCount++;
            else failures.push({ id: pattern.id, error: result.error.message });
          }
        }

        if (options.json) {
          printJson({
            dryRun: options.dryRun || false,
            eligibleCount: eligiblePatterns.length,
            promotedCount,
            failedCount: failures.length,
            threshold,
            successRateMin,
            confidenceMin,
            patterns: eligiblePatterns,
            failures,
          });
        } else {
          console.log(chalk.bold('\n🔄 Pattern Consolidation\n'));
          console.log(`  Promotion threshold: ${threshold} successful uses`);
          console.log(`  Minimum success rate: ${(successRateMin * 100).toFixed(0)}%`);
          console.log(`  Minimum confidence: ${(confidenceMin * 100).toFixed(0)}%`);
          console.log(`  Eligible patterns: ${eligiblePatterns.length}\n`);

          if (eligiblePatterns.length === 0) {
            console.log(chalk.dim('  No patterns eligible for promotion yet.'));
          } else {
            console.log(chalk.bold('  Patterns to promote:'));
            for (const p of eligiblePatterns) {
              console.log(`    ${chalk.cyan(p.name)}`);
              console.log(chalk.dim(`      Domain: ${p.domain}, Uses: ${p.successfulUses}, Rate: ${(p.successRate * 100).toFixed(0)}%`));
            }
            if (!options.dryRun) {
              console.log(chalk.green(`\n  Promoted: ${promotedCount}`));
              if (failures.length > 0) {
                console.log(chalk.red(`  Failed: ${failures.length}`));
                for (const failure of failures) {
                  console.log(chalk.dim(`    ${failure.id}: ${failure.error}`));
                }
              }
            } else {
              console.log(chalk.yellow('\n  Dry run - no changes made'));
            }
          }
          console.log('');
        }
        return;
      } catch (error) {
        printError(`consolidate failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: export
// ============================================================================

function registerExportCommand(learning: Command): void {
  learning
    .command('export')
    .description('Export learned patterns for sharing')
    .option('-o, --output <file>', 'Output file path', 'aqe-patterns.json')
    .option('-d, --domain <domain>', 'Filter by domain')
    .option('--long-term-only', 'Only export long-term patterns')
    .option('--json', 'Output as JSON (to stdout)')
    .action(async (options) => {
      try {
        // #1422: read-only. Starting the learning system seeded patterns into memory.db.
        const patterns = readPatternsReadOnly(getDbPath(), options.domain)
          .filter(p => !options.longTermOnly || p.tier === 'long-term');
        const measuredIds = measuredEvidenceAt(getDbPath());
        const exportData = {
          version: '3.0.0', exportedAt: new Date().toISOString(), source: process.cwd(),
          patternCount: patterns.length,
          patterns: patterns.map(p => ({
            id: p.id, name: p.name, description: p.description, patternType: p.patternType,
            qeDomain: p.qeDomain, tier: p.tier, confidence: p.confidence, successRate: p.successRate,
            successfulUses: p.successfulUses, qualityScore: p.qualityScore, template: p.template,
            // #1388: a curation marker only for rows applicable now, so a round trip
            // does not turn unproven patterns into curated ones.
            context: exportContext(p, measuredIds.success, measuredIds.revoked),
          })),
        };

        if (options.json) {
          printJson(exportData);
        } else {
          const outputPath = path.resolve(options.output);
          writeFileSync(outputPath, JSON.stringify(exportData, null, 2), 'utf-8');
          printSuccess(`Exported ${patterns.length} patterns to ${outputPath}`);
        }
        return;
      } catch (error) {
        printError(`export failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: import
// ============================================================================

/**
 * #1388: test generation applies an imported pattern only when the export
 * marked it curated (it was a seed, curated, or measured where it came from).
 * --curate marks every row instead, for a file the person vouches for.
 */
const CURATE_HELP = 'Vouch for every pattern in the file: test generation applies them without a measured success. '
  + 'Without it, only patterns the export marked as curated (built-in, imported with --curate, stored with "aqe hooks learn", '
  + 'or with a measured success) are applied.';

/**
 * Ids with a measured successful usage, and (#1426) ids whose measured failures
 * outweigh their successes, in the project's memory.db. Empty when it cannot be
 * read: no success counts, so nothing is exported as curated without evidence.
 */
function measuredEvidenceAt(dbPath: string): { success: Set<string>; revoked: Set<string> } {
  try {
    if (!existsSync(dbPath)) return { success: new Set(), revoked: new Set() };
    const db = openDatabase(dbPath, { readonly: true, fileMustExist: true });
    try { return { success: selectMeasuredSuccessIds(db), revoked: selectRevokedIds(db) }; } finally { db.close(); }
  } catch {
    return { success: new Set(), revoked: new Set() };
  }
}

/**
 * #1421: storePattern options for an import target. An update keeps the
 * existing row's tier and confidence; a new row starts as before.
 */
function storeTarget(target: ImportTarget): { qeDomain?: QEDomain; tier?: 'short-term' | 'long-term'; confidence?: number } {
  return target.exists
    ? { qeDomain: target.qeDomain, tier: target.tier, confidence: target.confidence }
    : { qeDomain: target.qeDomain };
}

/**
 * #1620: the name to store under. An update uses the matched row's stored
 * name, which differs from the cleaned imported name only for a row stored
 * before import cleaning (#1611); the upsert then updates that row instead of
 * adding a second one. A new row gets the cleaned name.
 */
function storeName(target: ImportTarget, cleanedName: string): string {
  return target.storedName ?? cleanedName;
}

function registerImportCommand(learning: Command): void {
  learning
    .command('import')
    .description('Import patterns from file')
    .requiredOption('-i, --input <file>', 'Input file path')
    .option('--dry-run', 'Show what would be imported without making changes')
    .option('--json', 'Output as JSON')
    .option('--curate', CURATE_HELP)
    .action(async (options) => {
      try {
        const inputPath = path.resolve(options.input);
        if (!existsSync(inputPath)) throw new Error(`File not found: ${inputPath}`);

        const content = readFileSync(inputPath, 'utf-8');
        const importData = safeJsonParse<Record<string, unknown>>(content);
        if (!importData.patterns || !Array.isArray(importData.patterns)) throw new Error('Invalid pattern file format');
        // #1388: make a self-declared curated pack visible.
        const curatedInFile = countCuratedInFile(importData.patterns as Array<{ context?: unknown }>);

        let imported = 0;
        let skipped = 0;
        let pendingIndex = 0;
        const errors: string[] = [];
        // #1611: names and descriptions are cleaned and bounded before storage.
        const cleaning = cleanImportedPatterns(importData.patterns);

        if (!options.dryRun) {
          // #1422: only a real import starts the learning system (it writes).
          const reasoningBank = await initializeLearningSystem();
          // #1421: read after start-up, so seeded rows are matched too.
          const targets = readImportTargets(getDbPath());
          for (const pattern of cleaning.patterns) {
            try {
              const target = targets.resolve(pattern.name, pattern.patternType, pattern.qeDomain);
              const result = await reasoningBank.storePattern({
                patternType: pattern.patternType, name: storeName(target, pattern.name),
                description: pattern.description, template: pattern.template,
                // #1421: the exported domain, and an existing row's tier and confidence.
                ...storeTarget(target),
                // #1388: keep the export's curation marker; --curate vouches for every row.
                context: importContext(pattern.context, options.curate === true),
              });
              if (result.success) {
                imported++;
                // #981 review N2: stored text-only (no embedding runtime) → vector pending.
                if (!(result.value.embedding && result.value.embedding.length > 0)) pendingIndex++;
              }
              // #981: the row committed; only its vector index is pending.
              else if (committedPendingIndexPatternId(result.error)) { imported++; pendingIndex++; }
              else { skipped++; errors.push(`${pattern.name}: ${result.error.message}`); }
            } catch (e) { skipped++; errors.push(`${pattern.name}: ${e instanceof Error ? e.message : 'unknown'}`); }
          }
        }

        if (options.json) {
          printJson({ dryRun: options.dryRun || false, totalPatterns: importData.patterns.length, imported, skipped, pendingIndex, errors, curatedInFile, curatedByFlag: options.curate === true, cleaned: cleaning.report });
        } else {
          console.log(chalk.bold('\n📥 Pattern Import\n'));
          console.log(`  Source: ${inputPath}`);
          console.log(`  Total patterns: ${importData.patterns.length}`);
          console.log(`  ${curationSummary(curatedInFile, importData.patterns.length, options.curate === true)}`);
          if (options.dryRun) {
            console.log(chalk.yellow('\n  Dry run - no changes made'));
            console.log(`  Would import: ${importData.patterns.length} patterns`);
          } else {
            console.log(chalk.green(`\n  Imported: ${imported}`));
            if (pendingIndex > 0) console.log(chalk.yellow(`  Vector index pending: ${pendingIndex} (run "aqe learning backfill-embeddings" once an embedder is available)`));
            if (skipped > 0) console.log(chalk.yellow(`  Skipped: ${skipped}`));
          }
          printCleaningSummary(cleaning.report);
          console.log('');
        }
        return;
      } catch (error) {
        printError(`import failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: reset
// ============================================================================

function registerResetCommand(learning: Command): void {
  learning
    .command('reset')
    .description('Reset learning data (patterns and metrics)')
    .option('--confirm', 'Confirm reset without prompting')
    .option('--patterns-only', 'Only reset patterns, keep metrics')
    .action(async (options) => {
      try {
        if (!options.confirm) {
          console.log(chalk.yellow('\n⚠️  This will reset your learning data.'));
          console.log(chalk.gray('    Use --confirm to proceed\n'));
          return;
        }

        const projectRoot = findProjectRoot();
        const dataDir = path.join(projectRoot, '.agentic-qe');
        const filesToReset = [
          path.join(dataDir, 'data', 'patterns'),
          path.join(dataDir, 'data', 'hnsw'),
        ];
        if (!options.patternsOnly) filesToReset.push(path.join(dataDir, 'data', 'learning-config.json'));

        console.log(chalk.bold('\n🗑️  Resetting Learning Data\n'));
        for (const file of filesToReset) {
          if (existsSync(file)) console.log(chalk.dim(`  Removing: ${path.relative(projectRoot, file)}`));
        }

        printSuccess('Learning data reset. Run "aqe init --auto" to reinitialize.\n');
        return;
      } catch (error) {
        printError(`reset failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: extract
// ============================================================================

function registerExtractCommand(learning: Command): void {
  learning
    .command('extract')
    .description('Extract QE patterns from existing learning experiences')
    .option('--min-reward <n>', 'Minimum reward threshold for pattern extraction', '0.7')
    .option('--min-count <n>', 'Minimum occurrences to form a pattern', '3')
    .option('--dry-run', 'Show what would be extracted without saving')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const projectRoot = findProjectRoot();
        const dbPath = path.join(projectRoot, '.agentic-qe', 'memory.db');
        if (!existsSync(dbPath)) throw new Error('No memory database found. Run "aqe init --auto" first.');

        const minReward = parseFloat(options.minReward);
        const minCount = parseInt(options.minCount, 10);

        console.log(chalk.bold('\n🔬 Pattern Extraction from Learning Experiences\n'));
        console.log(`  Min reward threshold: ${minReward}`);
        console.log(`  Min occurrences: ${minCount}\n`);

        const db = openDatabase(dbPath, { readonly: true });

        const experiences = db.prepare(`
          SELECT domain as task_type, COUNT(*) as count, AVG(quality) as avg_reward, MAX(quality) as max_reward,
                 MIN(quality) as min_reward, GROUP_CONCAT(DISTINCT agent) as actions
          FROM captured_experiences WHERE quality >= ? AND agent != 'cli-hook' AND ${OBSERVED_EXPERIENCE_SQL} GROUP BY domain HAVING COUNT(*) >= ? ORDER BY avg_reward DESC
        `).all(minReward, minCount) as Array<{
          task_type: string; count: number; avg_reward: number; max_reward: number; min_reward: number; actions: string;
        }>;

        let memoryPatterns: Array<{ key_prefix: string; count: number }> = [];
        try {
          memoryPatterns = db.prepare(`
            SELECT substr(key, 1, 40) as key_prefix, COUNT(*) as count
            FROM memory_entries WHERE key LIKE 'phase2/learning/%'
            GROUP BY substr(key, 1, 40) HAVING COUNT(*) >= ? ORDER BY COUNT(*) DESC LIMIT 20
          `).all(minCount) as Array<{ key_prefix: string; count: number }>;
        } catch { /* memory_entries table may not exist */ }

        db.close();

        const extractedPatterns: Array<{
          name: string; domain: QEDomain; patternType: string; confidence: number;
          sourceCount: number; avgReward: number; actions: string[];
        }> = [];

        for (const exp of experiences) {
          const domain = DOMAIN_MAPPING[exp.task_type] || 'code-intelligence';
          const patternType = PATTERN_TYPE_MAPPING[exp.task_type] || 'test-template';
          const actions = exp.actions ? exp.actions.split(',').slice(0, 5) : [];
          extractedPatterns.push({
            name: `${exp.task_type}-success-pattern`, domain, patternType,
            confidence: Math.min(0.95, exp.avg_reward / 2), sourceCount: exp.count, avgReward: exp.avg_reward, actions,
          });
        }

        if (options.json) {
          printJson({ minReward, minCount, dryRun: options.dryRun || false, experienceGroups: experiences.length, memoryPatterns: memoryPatterns.length, extractedPatterns });
        } else {
          console.log(chalk.bold('Learning Experience Groups:'));
          if (experiences.length === 0) {
            console.log(chalk.dim('  No qualifying experience groups found'));
          } else {
            for (const exp of experiences) {
              const rewardColor = exp.avg_reward >= 1.0 ? chalk.green : exp.avg_reward >= 0.5 ? chalk.yellow : chalk.red;
              console.log(`  ${chalk.cyan(exp.task_type)}`);
              console.log(`    Count: ${exp.count}, Avg Reward: ${rewardColor(exp.avg_reward.toFixed(2))}`);
            }
          }

          console.log(chalk.bold('\nMemory Pattern Sources:'));
          for (const mp of memoryPatterns.slice(0, 10)) console.log(`  ${mp.key_prefix}... (${mp.count})`);

          console.log(chalk.bold('\nExtracted Patterns:'));
          if (extractedPatterns.length === 0) {
            console.log(chalk.dim('  No patterns extracted'));
          } else {
            for (const p of extractedPatterns) {
              console.log(`  ${chalk.green('+')} ${chalk.cyan(p.name)}`);
              console.log(chalk.dim(`      Domain: ${p.domain}, Type: ${p.patternType}`));
              console.log(chalk.dim(`      Confidence: ${(p.confidence * 100).toFixed(0)}%, Sources: ${p.sourceCount}`));
            }
          }

          if (!options.dryRun && extractedPatterns.length > 0) {
            const reasoningBank = await initializeLearningSystem();
            let stored = 0;
            const errors: string[] = [];

            for (const p of extractedPatterns) {
              try {
                const templateContent = p.actions.length > 0
                  ? `// ${p.name}\n// Steps: ${p.actions.join(' -> ')}\n\n{{implementation}}`
                  : `// ${p.name}\n// Extracted pattern with ${p.sourceCount} successful uses\n\n{{implementation}}`;

                const result = await reasoningBank.storePattern({
                  patternType: p.patternType as QEPatternType, name: p.name,
                  description: `Extracted from ${p.sourceCount} learning experiences with avg reward ${p.avgReward.toFixed(2)}`,
                  template: { type: 'code', content: templateContent, variables: [{ name: 'implementation', type: 'code', required: true, description: 'Implementation code for this pattern' }] },
                  context: { tags: [p.domain, p.patternType, `sources:${p.sourceCount}`, `reward:${p.avgReward.toFixed(2)}`] },
                });
                // #981: a committed row with a pending vector index is stored.
                if (result.success || committedPendingIndexPatternId(result.error)) stored++;
                else errors.push(`${p.name}: ${result.error.message}`);
              } catch (e) { errors.push(`${p.name}: ${e instanceof Error ? e.message : 'unknown'}`); }
            }

            console.log(chalk.green(`\n✓ Stored ${stored} new patterns`));
            if (errors.length > 0 && errors.length <= 5) console.log(chalk.yellow(`  Errors: ${errors.slice(0, 3).join(', ')}${errors.length > 3 ? '...' : ''}`));
          } else if (options.dryRun) {
            console.log(chalk.yellow('\n  Dry run - no patterns stored'));
          }
          console.log('');
        }
        return;
      } catch (error) {
        printError(`extract failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: dashboard
// ============================================================================

function registerDashboardCommand(learning: Command): void {
  learning
    .command('dashboard')
    .description('Display learning system dashboard with metrics and trends')
    .option('--json', 'Output as JSON')
    .option('--save-snapshot', 'Save a daily metrics snapshot')
    .action(async (options) => {
      if (!requireInitializedProject({ json: options.json })) return;
      try {
        const projectRoot = findProjectRoot();
        const tracker = createLearningMetricsTracker(projectRoot);
        await tracker.initialize();

        if (options.saveSnapshot) { await tracker.saveSnapshot(); printSuccess('Daily snapshot saved'); }

        const dashboard = await tracker.getDashboardData();
        tracker.close();

        if (options.json) printJson(dashboard); else displayDashboard(dashboard);
        return;
      } catch (error) {
        printError(`dashboard failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: info
// ============================================================================

function registerInfoCommand(learning: Command): void {
  learning
    .command('info')
    .description('Show learning system configuration and paths')
    .action(async () => {
      try {
        const projectRoot = findProjectRoot();
        const dataDir = path.join(projectRoot, '.agentic-qe');

        console.log(chalk.bold('\n📋 AQE Learning System Info\n'));
        console.log(chalk.bold('Paths:'));
        console.log(`  Data directory: ${dataDir}`);
        console.log(`  Memory database: ${path.join(dataDir, 'memory.db')}`);
        console.log(`  HNSW index: ${path.join(dataDir, 'data', 'hnsw')}`);
        console.log(`  Patterns: ${path.join(dataDir, 'data', 'patterns')}`);

        console.log(chalk.bold('\nConfiguration:'));
        console.log(`  Learning enabled: ${process.env.AQE_LEARNING_ENABLED !== 'false' ? chalk.green('yes') : chalk.red('no')}`);
        console.log(`  V3 mode: ${process.env.AQE_V3_MODE === 'true' ? chalk.green('yes') : chalk.dim('no')}`);
        console.log(`  Promotion threshold: ${process.env.AQE_V3_PATTERN_PROMOTION_THRESHOLD || '3'} uses`);
        console.log(`  Success rate threshold: ${process.env.AQE_V3_SUCCESS_RATE_THRESHOLD || '0.7'}`);

        console.log(chalk.bold('\nDomains:'));
        console.log(`  ${QE_DOMAIN_LIST.join(', ')}`);

        console.log(chalk.bold('\nHooks:'));
        console.log('  Configure in .claude/settings.json');
        console.log('  Events: pre-edit, post-edit, pre-task, post-task, route\n');
        return;
      } catch (error) {
        printError(`info failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: backup
// ============================================================================

function registerBackupCommand(learning: Command): void {
  learning
    .command('backup')
    .description('Backup learning database to a file')
    .option('-o, --output <path>', 'Dedicated backup artifact path; never another live database')
    .option('--compress', 'Compress backup with gzip')
    .option('--verify', 'Verify backup integrity after creation')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const dbPath = getDbPath();
        if (!existsSync(dbPath)) throw new Error(`No learning database found at: ${dbPath}`);

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
        const defaultOutput = path.join(process.cwd(), 'backups', `learning-${timestamp}-${randomUUID()}.db`);
        const outputPath = options.output ? path.resolve(options.output) : defaultOutput;

        const snapshot = await backupLearningDatabase(dbPath, outputPath, options);
        const { backupPath: finalPath, sourceSizeKB, backupSizeKB: finalSizeKB, schemaVersion } = snapshot;
        const verificationResult = options.verify ? snapshot.verification : undefined;

        if (options.json) {
          printJson({ success: true, sourcePath: dbPath, backupPath: finalPath, sourceSizeKB, backupSizeKB: finalSizeKB, compressed: options.compress || false, schemaVersion, verification: verificationResult, timestamp: new Date().toISOString() });
        } else {
          console.log(chalk.bold('\n💾 Learning Database Backup\n'));
          console.log(`  Source: ${dbPath}`);
          console.log(`  Source size: ${sourceSizeKB} KB`);
          console.log(`  Backup: ${finalPath}`);
          console.log(`  Backup size: ${finalSizeKB} KB`);
          console.log(`  Schema version: ${schemaVersion}`);
          if (options.compress) {
            const compressionRatio = ((1 - finalSizeKB / sourceSizeKB) * 100).toFixed(1);
            console.log(`  Compression: ${compressionRatio}% reduction`);
          }
          if (verificationResult) {
            console.log(verificationResult.valid ? chalk.green(`  Verification: ${verificationResult.message}`) : chalk.red(`  Verification: ${verificationResult.message}`));
          }
          printSuccess(`Backup saved to: ${finalPath}\n`);
        }
        return;
      } catch (error) {
        printError(`backup failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: restore
// ============================================================================

function registerRestoreCommand(learning: Command): void {
  learning
    .command('restore')
    .description('Restore a verified learning database backup (stop project writers first)')
    .requiredOption('-i, --input <path>', 'Backup file path to restore from')
    .option('--verify', 'Verify backup integrity before restore (always enforced)')
    .option('--force', 'Overwrite existing database without confirmation')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const inputPath = path.resolve(options.input);
        const dbPath = getDbPath();
        if (!existsSync(inputPath)) throw new Error(`Backup file not found: ${inputPath}`);

        const restored = await restoreLearningDatabase(inputPath, dbPath, { force: options.force });
        const { sizeKB, schemaVersion, wasCompressed: isCompressed, safetyBackupPath } = restored;

        if (options.json) {
          printJson({ success: true, backupPath: inputPath, restoredPath: dbPath, sizeKB, schemaVersion, wasCompressed: isCompressed, safetyBackupPath, timestamp: new Date().toISOString() });
        } else {
          console.log(chalk.bold('\n🔄 Learning Database Restore\n'));
          console.log(`  Backup: ${inputPath}`);
          console.log(`  Restored to: ${dbPath}`);
          console.log(`  Size: ${sizeKB.toFixed(2)} KB`);
          console.log(`  Schema version: ${schemaVersion}`);
          if (safetyBackupPath) console.log(`  Previous database: ${safetyBackupPath}`);
          printSuccess('Database restored successfully\n');
        }
        return;
      } catch (error) {
        printError(`restore failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: verify
// ============================================================================

function registerVerifyCommand(learning: Command): void {
  learning
    .command('verify')
    .description('Verify learning database integrity')
    .option('-f, --file <path>', 'Database file to verify (defaults to current)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const dbPath = options.file ? path.resolve(options.file) : getDbPath();
        if (!existsSync(dbPath)) throw new Error(`Database file not found: ${dbPath}`);

        const verificationResult = await verifyDatabaseIntegrity(dbPath);
        const schemaVersion = await getSchemaVersion(dbPath);
        const fileStats = await stat(dbPath);

        const tableCounts: Record<string, number> = {};
        try {
          const db = openDatabase(dbPath, { readonly: true });
          for (const table of ['qe_patterns', 'qe_trajectories', 'captured_experiences', 'kv_store', 'vectors']) {
            try { const r = db.prepare(`SELECT COUNT(*) as count FROM ${table}`).get() as { count: number }; tableCounts[table] = r.count; } catch { /* table may not exist */ }
          }
          db.close();
        } catch { /* ignore */ }

        if (options.json) {
          printJson({ valid: verificationResult.valid, message: verificationResult.message, path: dbPath, sizeKB: parseFloat((fileStats.size / 1024).toFixed(2)), schemaVersion, tableCounts, timestamp: new Date().toISOString() });
        } else {
          console.log(chalk.bold('\n🔍 Database Verification\n'));
          console.log(`  Path: ${dbPath}`);
          console.log(`  Size: ${(fileStats.size / 1024).toFixed(2)} KB`);
          console.log(`  Schema version: ${schemaVersion}`);
          console.log(verificationResult.valid ? chalk.green(`  Status: ${verificationResult.message}`) : chalk.red(`  Status: ${verificationResult.message}`));
          if (Object.keys(tableCounts).length > 0) {
            console.log(chalk.bold('\nTable Counts:'));
            for (const [table, count] of Object.entries(tableCounts)) console.log(`  ${table}: ${count}`);
          }
          console.log('');
        }
        if (!verificationResult.valid) {
          throw new Error(`Database verification failed: ${verificationResult.message}`);
        }
        return;
      } catch (error) {
        printError(`verify failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: export-full
// ============================================================================

/** An ISO time for the export, or nothing when the stored time is missing or not a date. */
function isoTime(value: Date | string | undefined): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  return value || undefined;
}

function registerExportFullCommand(learning: Command): void {
  learning
    .command('export-full')
    .description('Export all learning data including patterns, trajectories, and experiences')
    .option('-o, --output <file>', 'Output file path', 'aqe-learning-export.json')
    .option('--compress', 'Compress output with gzip')
    .option('--include-trajectories', 'Include learning trajectories')
    .option('--include-experiences', 'Include learning experiences')
    .option('--json', 'Output as JSON (to stdout)')
    .action(async (options) => {
      try {
        const dbPath = getDbPath();
        if (!existsSync(dbPath)) throw new Error('No learning database found. Run "aqe init --auto" first.');

        const schemaVersion = await getSchemaVersion(dbPath);
        // #1422: read-only. Starting the learning system seeded patterns into memory.db.
        const measuredIds = measuredEvidenceAt(dbPath);
        const patterns = readPatternsReadOnly(dbPath).map(p => ({
          id: p.id, name: p.name, description: p.description,
          patternType: p.patternType, qeDomain: p.qeDomain, tier: p.tier,
          confidence: p.confidence, successRate: p.successRate,
          successfulUses: p.successfulUses, qualityScore: p.qualityScore,
          template: p.template, context: exportContext(p, measuredIds.success, measuredIds.revoked),
          createdAt: isoTime(p.createdAt),
          lastUsedAt: isoTime(p.lastUsedAt),
        }));

        const exportData: LearningExportData = {
          version: EXPORT_FORMAT_VERSION, exportedAt: new Date().toISOString(), source: process.cwd(),
          schemaVersion, patternCount: patterns.length, patterns,
        };

        if (options.includeTrajectories) {
          try {
            const db = openDatabase(dbPath, { readonly: true });
            // #1493: legacy post-task trajectories record a constant success
            const trajectories = db.prepare(`SELECT id, task, agent, domain, success, steps_json FROM qe_trajectories WHERE ${observedTrajectorySql(db)} ORDER BY started_at DESC LIMIT 1000`).all() as Array<{ id: string; task: string; agent: string; domain: string; success: number; steps_json: string }>;
            exportData.trajectories = trajectories.map(t => ({ id: t.id, task: t.task, agent: t.agent, domain: t.domain, success: t.success, stepsJson: t.steps_json }));
            db.close();
          } catch { /* table may not exist */ }
        }

        if (options.includeExperiences) {
          try {
            const db = openDatabase(dbPath, { readonly: true });
            const experiences = db.prepare(`SELECT domain as task_type, agent as action, AVG(quality) as avg_reward, COUNT(*) as count FROM captured_experiences WHERE agent != 'cli-hook' AND ${OBSERVED_EXPERIENCE_SQL} GROUP BY domain, agent ORDER BY count DESC LIMIT 500`).all() as Array<{ task_type: string; action: string; avg_reward: number; count: number }>;
            exportData.experiences = experiences.map(e => ({ taskType: e.task_type, action: e.action, reward: e.avg_reward, count: e.count }));
            const metaRow = db.prepare(`SELECT COUNT(*) as total, AVG(quality) as avg_reward FROM captured_experiences WHERE agent != 'cli-hook' AND ${OBSERVED_EXPERIENCE_SQL}`).get() as { total: number; avg_reward: number };
            exportData.metadata = { totalExperiences: metaRow.total, avgReward: metaRow.avg_reward };
            db.close();
          } catch { /* table may not exist */ }
        }

        if (options.json) {
          printJson(exportData);
        } else {
          let outputPath = path.resolve(options.output);
          writeFileSync(outputPath, JSON.stringify(exportData, null, 2), 'utf-8');
          if (options.compress) { const compressedPath = await compressFile(outputPath); await unlink(outputPath); outputPath = compressedPath; }

          console.log(chalk.bold('\n📤 Learning Data Export\n'));
          console.log(`  Patterns: ${patterns.length}`);
          if (exportData.trajectories) console.log(`  Trajectories: ${exportData.trajectories.length}`);
          if (exportData.experiences) console.log(`  Experience groups: ${exportData.experiences.length}`);
          console.log(`  Schema version: ${schemaVersion}`);
          console.log(`  Export format: ${EXPORT_FORMAT_VERSION}`);
          printSuccess(`Exported to: ${outputPath}\n`);
        }
        return;
      } catch (error) {
        printError(`export-full failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: import-merge
// ============================================================================

function registerImportMergeCommand(learning: Command): void {
  learning
    .command('import-merge')
    .description('Import and merge patterns from export file (preserves existing data)')
    .requiredOption('-i, --input <file>', 'Input file path')
    .option('--skip-duplicates', 'Skip patterns that already exist (same name, domain and type; default: update)')
    .option('--dry-run', 'Show what would be imported without making changes')
    .option('--json', 'Output as JSON')
    .option('--curate', CURATE_HELP)
    .action(async (options) => {
      try {
        const inputPath = path.resolve(options.input);
        if (!existsSync(inputPath)) throw new Error(`File not found: ${inputPath}`);

        let content: string;
        if (inputPath.endsWith('.gz')) {
          const tempPath = inputPath.replace('.gz', '.tmp.json');
          await decompressFile(inputPath, tempPath);
          content = readFileSync(tempPath, 'utf-8');
          await unlink(tempPath);
        } else {
          content = readFileSync(inputPath, 'utf-8');
        }

        const importData = safeJsonParse<LearningExportData>(content);
        if (!importData.patterns || !Array.isArray(importData.patterns)) throw new Error('Invalid import file format: missing patterns array');
        // #1388: make a self-declared curated pack visible.
        const curatedInFile = countCuratedInFile(importData.patterns as Array<{ context?: unknown }>);

        let imported = 0, skipped = 0, updated = 0;
        const errors: string[] = [];
        // #1611: names and descriptions are cleaned and bounded before storage.
        const cleaning = cleanImportedPatterns(importData.patterns);
        // #1421/#1422: existing rows are read read-only; a real import reads them
        // after start-up, so seeded rows count as existing.
        let existingCount = 0;
        const existingTargets = (): ImportTargets => {
          const targets = readImportTargets(getDbPath());
          existingCount = targets.size;
          return targets;
        };

        if (!options.dryRun) {
          const reasoningBank = await initializeLearningSystem();
          const targets = existingTargets();
          for (const pattern of cleaning.patterns) {
            const target = targets.resolve(pattern.name, pattern.patternType, pattern.qeDomain);
            const isDuplicate = target.exists;
            if (isDuplicate && options.skipDuplicates) { skipped++; continue; }
            try {
              // #1421: the exported domain, and an existing row's tier and confidence.
              const result = await reasoningBank.storePattern({ patternType: pattern.patternType as QEPatternType, name: storeName(target, pattern.name), description: pattern.description, template: pattern.template as Omit<QEPatternTemplate, 'example'>, ...storeTarget(target), context: importContext(pattern.context as Partial<QEPatternContext> | undefined, options.curate === true) });
              // #981: a committed row with a pending vector index is imported.
              if (result.success || committedPendingIndexPatternId(result.error)) { if (isDuplicate) updated++; else imported++; }
              else { skipped++; errors.push(`${pattern.name}: ${result.error.message}`); }
            } catch (e) { skipped++; errors.push(`${pattern.name}: ${e instanceof Error ? e.message : 'unknown'}`); }
          }
        }

        let wouldImport = 0, wouldSkip = 0, wouldUpdate = 0;
        if (options.dryRun) {
          const targets = existingTargets();
          for (const pattern of cleaning.patterns) {
            const isDuplicate = targets.resolve(pattern.name, pattern.patternType, pattern.qeDomain).exists;
            if (isDuplicate && options.skipDuplicates) wouldSkip++;
            else if (isDuplicate) wouldUpdate++;
            else wouldImport++;
          }
        }

        if (options.json) {
          printJson({ dryRun: options.dryRun || false, importVersion: importData.version, totalPatterns: importData.patterns.length, imported: options.dryRun ? wouldImport : imported, updated: options.dryRun ? wouldUpdate : updated, skipped: options.dryRun ? wouldSkip : skipped, errors: errors.slice(0, 10), curatedInFile, curatedByFlag: options.curate === true, cleaned: cleaning.report });
        } else {
          console.log(chalk.bold('\n📥 Learning Data Import (Merge)\n'));
          console.log(`  Source: ${inputPath}`);
          console.log(`  Export version: ${importData.version || 'unknown'}`);
          console.log(`  Total patterns: ${importData.patterns.length}`);
          console.log(`  Existing patterns: ${existingCount}`);
          console.log(`  ${curationSummary(curatedInFile, importData.patterns.length, options.curate === true)}`);

          if (options.dryRun) {
            console.log(chalk.yellow('\n  Dry run - no changes made'));
            console.log(`  Would import: ${wouldImport}\n  Would update: ${wouldUpdate}\n  Would skip: ${wouldSkip}`);
          } else {
            console.log(chalk.green(`\n  Imported: ${imported}`));
            console.log(chalk.blue(`  Updated: ${updated}`));
            if (skipped > 0) console.log(chalk.yellow(`  Skipped: ${skipped}`));
            if (errors.length > 0) console.log(chalk.red(`  Errors: ${errors.length}`));
          }
          printCleaningSummary(cleaning.report);
          console.log('');
        }
        return;
      } catch (error) {
        printError(`import-merge failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: dream
// ============================================================================

function registerDreamCommand(learning: Command): void {
  learning
    .command('dream')
    .description('Run dream cycles for pattern discovery via spreading activation')
    .option('--duration <ms>', 'Duration of dream cycle in milliseconds', '30000')
    .option('--quick', 'Run a quick 5-second dream cycle')
    .option('--full', 'Run a full 30-second dream cycle')
    .option('--status', 'Show dream system status')
    .option('--history', 'Show past dream cycles')
    .option('--insights', 'Show pending insights from previous cycles')
    .option('--apply <id>', 'Apply a specific insight by ID')
    .option('--limit <n>', 'Maximum results for history/insights', '20')
    .option('--min-patterns <n>', 'Minimum patterns required to dream', '10')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        // #1498: --status/--history/--insights only read past cycles.
        if ((options.status || options.history || options.insights)
          && !requireInitializedProject({ json: options.json })) return;
        const { createDreamEngine, withSafeInsightText } = await import('../../learning/dream/index.js');
        const { assertDreamExecutionAllowed } = await import('../../learning/dream/dream-policy.js');

        if (options.status) {
          const engine = createDreamEngine();
          await engine.initialize();
          const isDreaming = engine.isDreaming();
          const history = await engine.getDreamHistory(100);
          const pending = await engine.getPendingInsights(100);
          const totalInsights = history.reduce((sum, c) => sum + c.insightsGenerated, 0);
          const lastCycle = history[0];

          if (options.json) {
            printJson({ isDreaming, totalCycles: history.length, totalInsights, pendingInsights: pending.length, lastDreamTime: lastCycle?.startTime.toISOString() || null });
          } else {
            console.log(chalk.bold('\n🌙 Dream System Status\n'));
            console.log(`  Currently dreaming: ${isDreaming ? chalk.green('Yes') : chalk.dim('No')}`);
            console.log(`  Total dream cycles: ${history.length}`);
            console.log(`  Total insights generated: ${totalInsights}`);
            console.log(`  Pending insights: ${pending.length}`);
            console.log(`  Last dream: ${lastCycle ? lastCycle.startTime.toISOString() : chalk.dim('never')}`);
            if (history.length > 0) {
              console.log(chalk.bold('\n  Recent cycles:'));
              for (const c of history.slice(0, 3)) {
                const status = c.status === 'completed' ? chalk.green(c.status) : chalk.yellow(c.status);
                console.log(`    ${c.id.slice(0, 8)} | ${status} | ${c.durationMs || 0}ms | ${c.insightsGenerated} insights`);
              }
            }
            console.log('');
          }
          await engine.close();
          return;
        }

        if (options.history) {
          const limit = parseInt(options.limit, 10);
          const engine = createDreamEngine();
          await engine.initialize();
          const cycles = await engine.getDreamHistory(limit);

          if (options.json) {
            printJson(cycles.map(c => ({ id: c.id, startTime: c.startTime.toISOString(), endTime: c.endTime?.toISOString(), durationMs: c.durationMs, status: c.status, conceptsProcessed: c.conceptsProcessed, associationsFound: c.associationsFound, insightsGenerated: c.insightsGenerated })));
          } else {
            console.log(chalk.bold(`\n🌙 Dream Cycle History (${cycles.length} cycles)\n`));
            if (cycles.length === 0) { console.log(chalk.dim('  No dream cycles found. Run: aqe learning dream')); }
            else { for (const c of cycles) { const status = c.status === 'completed' ? chalk.green('✓') : c.status === 'failed' ? chalk.red('✗') : chalk.yellow('⋯'); console.log(`  ${status} ${c.id.slice(0, 8)} | ${c.startTime.toISOString()}`); console.log(chalk.dim(`    Duration: ${c.durationMs || 0}ms | Concepts: ${c.conceptsProcessed} | Associations: ${c.associationsFound} | Insights: ${c.insightsGenerated}`)); } }
            console.log('');
          }
          await engine.close();
          return;
        }

        if (options.insights) {
          const limit = parseInt(options.limit, 10);
          const engine = createDreamEngine();
          await engine.initialize();
          // #1621: insight text quotes stored pattern text; print it without unsafe characters.
          const pending = (await engine.getPendingInsights(limit)).map(withSafeInsightText);

          if (options.json) {
            printJson(pending.map(i => ({ id: i.id, type: i.type, description: i.description, noveltyScore: i.noveltyScore, confidenceScore: i.confidenceScore, actionable: i.actionable, applied: i.applied || false, suggestedAction: i.suggestedAction, createdAt: i.createdAt?.toISOString() })));
          } else {
            console.log(chalk.bold(`\n💡 Pending Dream Insights (${pending.length})\n`));
            if (pending.length === 0) { console.log(chalk.dim('  No pending insights. Run a dream cycle first: aqe learning dream')); }
            else { for (const i of pending) { const novelty = i.noveltyScore >= 0.7 ? chalk.green(`${(i.noveltyScore * 100).toFixed(0)}%`) : chalk.yellow(`${(i.noveltyScore * 100).toFixed(0)}%`); const confidence = i.confidenceScore >= 0.7 ? chalk.green(`${(i.confidenceScore * 100).toFixed(0)}%`) : chalk.yellow(`${(i.confidenceScore * 100).toFixed(0)}%`); console.log(`  ${chalk.cyan(i.id.slice(0, 8))} [${i.type}] ${i.actionable ? '⚡' : '  '}`); console.log(`    ${i.description}`); console.log(chalk.dim(`    Novelty: ${novelty} | Confidence: ${confidence}`)); if (i.suggestedAction) console.log(chalk.dim(`    Action: ${i.suggestedAction}`)); } }
            console.log('');
          }
          await engine.close();
          return;
        }

        if (options.apply) {
          const insightId = options.apply;
          const engine = createDreamEngine();
          await engine.initialize();
          const pending = await engine.getPendingInsights(100);
          const insight = pending.find(i => i.id === insightId || i.id.startsWith(insightId));

          if (!insight) { await engine.close(); throw new Error(`Insight not found: ${insightId}`); }
          if (!insight.actionable) { await engine.close(); throw new Error(`Insight ${insightId} is not actionable`); }

          const result = await engine.applyInsight(insight.id);
          const reasoningBank = await initializeLearningSystem();
          const patternResult = await reasoningBank.storePattern({
            patternType: 'test-template', name: `Dream Insight: ${insight.type}`,
            description: `${insight.description} (confidence: ${insight.confidenceScore.toFixed(2)})`,
            template: { type: 'workflow', content: insight.suggestedAction || insight.description, variables: [] },
            context: { tags: ['dream-generated', insight.type, ...insight.sourceConcepts.slice(0, 3)], complexity: 'medium' },
          });

          // #981: a committed row with a pending vector index is a created pattern.
          const createdPatternId = patternResult.success
            ? patternResult.value.id
            : committedPendingIndexPatternId(patternResult.error);
          if (options.json) {
            printJson({ insightId: insight.id, applied: result.success, patternId: createdPatternId, error: result.error || (createdPatternId ? null : patternResult.success ? null : patternResult.error?.message) });
          } else {
            if (result.success) { printSuccess(`Applied insight ${insight.id.slice(0, 8)}`); if (createdPatternId) printSuccess(`Created pattern ${createdPatternId} in ReasoningBank`); }
            else printError(`Failed to apply insight: ${result.error}`);
          }
          await engine.close();
          if (!result.success) {
            throw new Error(`Failed to apply insight: ${result.error}`);
          }
          return;
        }

        // --- Run Dream Cycle ---
        // #1581: AQE_DREAM_EXECUTION=disabled refuses before the engine opens
        // the database, so nothing is written.
        assertDreamExecutionAllowed();
        let durationMs = parseInt(options.duration, 10);
        if (options.quick) durationMs = 5000;
        if (options.full) durationMs = 30000;
        durationMs = Math.min(durationMs, 60000);

        const minPatterns = parseInt(options.minPatterns, 10);
        printInfo(`Starting dream cycle (${durationMs}ms, min ${minPatterns} patterns)...`);

        const engine = createDreamEngine({ maxDurationMs: durationMs, minConceptsRequired: minPatterns });
        await engine.initialize();

        const reasoningBank = await initializeLearningSystem();
        const patternsResult = await reasoningBank.searchPatterns('', { limit: 100, minConfidence: 0.3 });

        let loaded = 0;
        if (patternsResult.success && patternsResult.value.length > 0) {
          const importPatterns = patternsResult.value.map(result => ({
            id: result.pattern.id, name: result.pattern.name,
            description: result.pattern.description || `${result.pattern.patternType} pattern`,
            domain: result.pattern.qeDomain || 'learning-optimization',
            patternType: result.pattern.patternType, confidence: result.pattern.confidence,
            // A real 0% stays 0%; a pattern never used has no rate (#1142 review).
            successRate: result.pattern.usageCount > 0 ? result.pattern.successRate : undefined,
          }));
          loaded = await engine.loadPatternsAsConcepts(importPatterns);
          printInfo(`Loaded ${loaded} patterns from ReasoningBank as concepts`);
        } else {
          printInfo('No patterns found in ReasoningBank — dreaming with existing concepts');
        }

        const result = await engine.dream(durationMs);
        // #1621: insight text quotes stored pattern text; print it without unsafe characters.
        const insights = result.insights.map(withSafeInsightText);

        if (options.json) {
          printJson({
            cycleId: result.cycle.id, status: result.cycle.status, durationMs: result.cycle.durationMs || 0,
            conceptsProcessed: result.cycle.conceptsProcessed, associationsFound: result.cycle.associationsFound,
            insightsGenerated: result.cycle.insightsGenerated, activationStats: result.activationStats,
            patternsCreated: result.patternsCreated,
            retention: result.retention
              ? { enabled: result.retention.enabled, steps: describeDreamRetention(result.retention) }
              : undefined,
            insights: insights.map(i => ({ id: i.id, type: i.type, description: i.description, noveltyScore: i.noveltyScore, confidenceScore: i.confidenceScore, actionable: i.actionable })),
          });
        } else {
          console.log(chalk.bold('\n🌙 Dream Cycle Complete\n'));
          console.log(`  Cycle ID:       ${result.cycle.id.slice(0, 8)}`);
          console.log(`  Status:         ${result.cycle.status === 'completed' ? chalk.green('completed') : chalk.yellow(result.cycle.status)}`);
          console.log(`  Duration:       ${result.cycle.durationMs || 0}ms`);
          console.log(`  Concepts:       ${result.cycle.conceptsProcessed}`);
          console.log(`  Associations:   ${result.cycle.associationsFound}`);
          console.log(`  Insights:       ${result.cycle.insightsGenerated}`);
          for (const line of result.retention ? describeDreamRetention(result.retention) : []) {
            console.log(`  Retention:      ${line}`);
          }

          if (result.activationStats) {
            console.log(chalk.bold('\n  Activation Stats:'));
            console.log(`    Iterations:   ${result.activationStats.totalIterations}`);
            console.log(`    Peak level:   ${result.activationStats.peakActivation.toFixed(3)}`);
            console.log(`    Nodes active: ${result.activationStats.nodesActivated}`);
          }

          if (insights.length > 0) {
            console.log(chalk.bold('\n  Generated Insights:'));
            for (const i of insights) {
              const novelty = i.noveltyScore >= 0.7 ? chalk.green(`${(i.noveltyScore * 100).toFixed(0)}%`) : chalk.yellow(`${(i.noveltyScore * 100).toFixed(0)}%`);
              console.log(`    ${chalk.cyan(i.id.slice(0, 8))} [${i.type}] ${i.actionable ? '⚡ actionable' : ''}`);
              console.log(`      ${i.description}`);
              console.log(chalk.dim(`      Novelty: ${novelty} | Confidence: ${(i.confidenceScore * 100).toFixed(0)}%`));
            }
            console.log(chalk.dim(`\n  Apply insights with: aqe learning dream --apply <insight-id>`));
          } else {
            console.log(chalk.dim('\n  No insights generated this cycle.'));
            console.log(chalk.dim('  Try loading more patterns or running a longer cycle.'));
          }
          console.log('');
        }

        await engine.close();
        return;
      } catch (error) {
        printError(`dream failed: ${error instanceof Error ? error.message : 'unknown'}`);
        // #1581: an operator policy refusal is not a crash: exit code 1, no
        // stack trace, and no second "Failed to load command" line.
        if (error instanceof Error && error.name === 'DreamExecutionDisabledError') {
          if (options.json) printJson({ success: false, error: error.message, code: 'DREAM_EXECUTION_DISABLED' });
          process.exitCode = 1;
          return;
        }
        if (error instanceof Error && error.stack) console.error(chalk.dim(error.stack));
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: repair
// ============================================================================

function registerRepairCommand(learning: Command): void {
  learning
    .command('repair')
    .description('Repair a corrupted learning database (dump + reimport to rebuild indexes)')
    .option('-f, --file <path>', 'Database file to repair (defaults to current project)')
    .option('--dry-run', 'Show what would be done without modifying files')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const dbPath = options.file ? path.resolve(options.file) : getDbPath();
        if (!existsSync(dbPath)) throw new Error(`Database file not found: ${dbPath}`);

        // Step 1: Check integrity first
        const integrityResult = await verifyDatabaseIntegrity(dbPath);

        if (integrityResult.valid) {
          if (options.json) {
            printJson({ status: 'healthy', message: 'Database is already healthy, no repair needed', path: dbPath });
          } else {
            printSuccess('Database integrity check passed — no repair needed.');
          }
          return;
        }

        printInfo(`Corruption detected: ${integrityResult.message}`);

        // Step 2: Count rows before repair
        const rowCountsBefore: Record<string, number> = {};
        try {
          const db = openDatabase(dbPath, { readonly: true });
          const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
          for (const t of tables) {
            try {
              const r = db.prepare(`SELECT COUNT(*) as count FROM "${t.name}"`).get() as { count: number };
              rowCountsBefore[t.name] = r.count;
            } catch { /* corrupted table, count what we can */ }
          }
          db.close();
        } catch { /* ignore count failures */ }

        const totalBefore = Object.values(rowCountsBefore).reduce((a, b) => a + b, 0);
        printInfo(`Found ${Object.keys(rowCountsBefore).length} tables, ~${totalBefore} total rows`);

        if (options.dryRun) {
          if (options.json) {
            printJson({ status: 'dry-run', corruptionDetected: true, message: integrityResult.message, tables: rowCountsBefore, totalRows: totalBefore });
          } else {
            console.log(chalk.bold('\nDry run — would perform these steps:'));
            console.log('  1. Backup corrupted DB');
            console.log('  2. Dump all data via .dump');
            console.log('  3. Reimport into fresh DB (rebuilds all indexes)');
            console.log('  4. Verify integrity of repaired DB');
            console.log('  5. Verify row counts match');
            console.log('  6. Swap repaired DB into place');
            console.log('');
          }
          return;
        }

        // Step 3: Backup
        const backupPath = `${dbPath}.bak-${Date.now()}`;
        copyFileSync(dbPath, backupPath);
        printInfo(`Backup created: ${backupPath}`);

        // Step 4: Remove stale WAL/SHM
        for (const suffix of ['-wal', '-shm']) {
          const walFile = dbPath + suffix;
          if (existsSync(walFile)) {
            await unlink(walFile);
          }
        }

        // Step 5: Dump and reimport using sqlite3 CLI.
        // IMPORTANT: use execFileSync (no shell) + explicit stream/input wiring
        // so the user-supplied --file path cannot break out of shell quoting.
        // Historical bug: paths were shell-interpolated into execSync, allowing
        // a crafted --file to inject arbitrary commands.
        const { execFileSync } = await import('node:child_process');
        const { openSync, closeSync, readFileSync } = await import('node:fs');
        const repairedPath = `${dbPath}.repaired`;
        const dumpPath = `${dbPath}.dump.sql`;

        try {
          // Dump all data — redirect stdout to dumpPath via a file descriptor.
          const dumpFd = openSync(dumpPath, 'w');
          try {
            execFileSync('sqlite3', [dbPath, '.dump'], {
              stdio: ['ignore', dumpFd, 'pipe'],
              timeout: 120000,
            });
          } finally {
            closeSync(dumpFd);
          }

          // Reimport into fresh DB — feed dump contents via stdin.
          execFileSync('sqlite3', [repairedPath], {
            input: readFileSync(dumpPath),
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 120000,
          });

          // Enable WAL on repaired DB — pragma is a literal arg, no shell.
          execFileSync('sqlite3', [repairedPath, 'PRAGMA journal_mode=WAL;'], {
            stdio: 'pipe',
          });
        } catch (dumpError) {
          // Clean up partial files
          if (existsSync(repairedPath)) await unlink(repairedPath);
          if (existsSync(dumpPath)) await unlink(dumpPath);
          throw new Error(`sqlite3 dump/reimport failed: ${dumpError instanceof Error ? dumpError.message : 'unknown'}. Is sqlite3 installed?`);
        }

        // Step 6: Verify repaired DB
        const repairedIntegrity = await verifyDatabaseIntegrity(repairedPath);
        if (!repairedIntegrity.valid) {
          if (existsSync(dumpPath)) await unlink(dumpPath);
          throw new Error(`Repaired DB still has integrity issues: ${repairedIntegrity.message}. Backup preserved at ${backupPath}`);
        }

        // Step 7: Verify row counts
        const rowCountsAfter: Record<string, number> = {};
        const repairedDb = openDatabase(repairedPath, { readonly: true });
        const repairedTables = repairedDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
        for (const t of repairedTables) {
          try {
            const r = repairedDb.prepare(`SELECT COUNT(*) as count FROM "${t.name}"`).get() as { count: number };
            rowCountsAfter[t.name] = r.count;
          } catch { /* skip */ }
        }
        repairedDb.close();

        const totalAfter = Object.values(rowCountsAfter).reduce((a, b) => a + b, 0);

        // Step 8: Swap
        renameSync(dbPath, `${dbPath}.pre-repair`);
        renameSync(repairedPath, dbPath);

        // Clean up dump file
        if (existsSync(dumpPath)) await unlink(dumpPath);

        if (options.json) {
          printJson({
            status: 'repaired',
            backupPath,
            rowsBefore: totalBefore,
            rowsAfter: totalAfter,
            tablesRepaired: Object.keys(rowCountsAfter).length,
            rowCounts: rowCountsAfter,
          });
        } else {
          printSuccess('Database repaired successfully!');
          console.log(`  Backup:       ${backupPath}`);
          console.log(`  Rows before:  ${totalBefore}`);
          console.log(`  Rows after:   ${totalAfter}`);
          if (totalAfter < totalBefore) {
            console.log(chalk.yellow(`  Warning: ${totalBefore - totalAfter} rows may have been lost due to data page corruption`));
          }
          console.log(`  Tables:       ${Object.keys(rowCountsAfter).length}`);
          console.log(`  Integrity:    ${chalk.green('OK')}`);
          console.log('');
        }
        return;
      } catch (error) {
        printError(`repair failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: health (Task 2.4 - Regret Tracking & Learning Health)
// ============================================================================

/**
 * Get trend arrow and label for a growth rate classification
 */
function growthRateDisplay(rate: GrowthRate): { arrow: string; label: string; color: (s: string) => string } {
  switch (rate) {
    case 'sublinear':
      return { arrow: '\u25B2', label: 'Sublinear (learning)', color: chalk.green };
    case 'linear':
      return { arrow: '\u2192', label: 'Linear (stagnating)', color: chalk.yellow };
    case 'superlinear':
      return { arrow: '\u25BC', label: 'Superlinear (degrading)', color: chalk.red };
    case 'insufficient_data':
    default:
      return { arrow: '?', label: 'Insufficient data', color: chalk.dim };
  }
}

function registerHealthCommand(learning: Command): void {
  learning
    .command('health')
    .description('Display per-domain learning health based on regret tracking')
    .option('--json', 'Output as JSON')
    .option('--domain <domain>', 'Filter to a specific domain')
    .action(async (options) => {
      try {
        const projectRoot = findProjectRoot();
        const dbPath = path.join(projectRoot, '.agentic-qe', 'memory.db');

        if (!existsSync(dbPath)) {
          throw new Error('Database not found. Run "aqe init --auto" first.');
        }

        // Build regret data from captured experiences per domain
        const tracker = createRegretTracker();
        const db = openDatabase(dbPath, { readonly: true });

        // Check for captured_experiences table
        const tableExists = db.prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name='captured_experiences'`
        ).get();

        if (tableExists) {
          // Query experiences grouped by domain, ordered by time
          const domainFilter = options.domain
            ? `AND domain = ?` : '';
          const params: unknown[] = [];
          if (options.domain) params.push(options.domain);

          const rows = db.prepare(`
            SELECT domain, quality, success, started_at
            FROM captured_experiences
            WHERE agent != 'cli-hook'
              AND ${OBSERVED_EXPERIENCE_SQL}
              AND domain IS NOT NULL
              AND domain != ''
              ${domainFilter}
            ORDER BY started_at ASC
          `).all(...params) as Array<{
            domain: string;
            quality: number;
            success: number;
            started_at: string;
          }>;

          for (const row of rows) {
            const reward = row.quality ?? (row.success ? 1.0 : 0.0);
            const optimalReward = 1.0;
            tracker.recordDecision(row.domain, reward, optimalReward);
          }
        }

        db.close();

        const healthSummary = tracker.getHealthSummary();

        if (options.json) {
          printJson(healthSummary);
          return;
        }

        // Display health dashboard
        console.log('');
        console.log(chalk.bold('Learning Health Dashboard:'));

        if (healthSummary.length === 0) {
          console.log(chalk.dim('  No domain data available. Run some QE tasks to generate learning data.'));
          console.log('');
          return;
        }

        // Find the longest domain name for alignment
        const maxDomainLen = Math.max(...healthSummary.map(s => s.domain.length), 20);

        for (const summary of healthSummary) {
          const { arrow, label, color } = growthRateDisplay(summary.growthRate);
          const domainName = padRight(summary.domain + ':', maxDomainLen + 1);
          const statusStr = color(`${arrow} ${padRight(label, 26)}`);
          const regretStr = `regret: ${summary.cumulativeRegret.toFixed(1)}`;
          const decisionsStr = `decisions: ${summary.totalDecisions}`;
          console.log(`  ${domainName} ${statusStr} ${regretStr}   ${decisionsStr}`);
        }

        // Show summary line
        const stagnating = healthSummary.filter(s => s.stagnating);
        if (stagnating.length > 0) {
          console.log('');
          console.log(chalk.yellow(
            `  Warning: ${stagnating.length} domain(s) showing stagnation: ${stagnating.map(s => s.domain).join(', ')}`
          ));
        }

        const learning = healthSummary.filter(s => s.growthRate === 'sublinear');
        if (learning.length > 0) {
          console.log(chalk.green(
            `  ${learning.length} domain(s) actively learning`
          ));
        }

        console.log('');
        return;
      } catch (error) {
        printError(`health check failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Subcommand: loop-health (#488 B.2)
// ============================================================================

/**
 * Component staleness thresholds (ms). Each component has its own expected
 * cadence — the bridge polls every 5s, the learning worker ticks every 30
 * min, the dream scheduler is variable. Anything older than ~2x its cadence
 * counts as stale and operators should investigate.
 */
const COMPONENT_STALE_THRESHOLDS: Record<string, number> = {
  bridge: 30_000,              // 5s poll → stale at 30s
  learningWorker: 2 * 3600_000, // 30 min tick → stale at 2h
  dreamScheduler: 2 * 3600_000, // similar cadence to worker
};

function registerLoopHealthCommand(learning: Command): void {
  learning
    .command('loop-health')
    .description('Show pipeline component liveness for the self-learning loop')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const projectRoot = findProjectRoot();
        const dbPath = path.join(projectRoot, '.agentic-qe', 'memory.db');

        if (!existsSync(dbPath)) {
          throw new Error('Database not found. Run "aqe init --auto" first.');
        }

        const db = openDatabase(dbPath, { readonly: true });

        let raw: string | undefined;
        try {
          // Try the unified kv_store first (kernel-owned key).
          const row = db
            .prepare(
              `SELECT value FROM kv_store WHERE key = 'learning:loop-health' LIMIT 1`,
            )
            .get() as { value: string } | undefined;
          raw = row?.value;
        } catch {
          // kv_store may not exist yet on a freshly-init'd shop.
        }

        // ADR-095: routing diversification stats (7-day rolling window)
        let routingStats: null | {
          totalDecisions: number;
          explorationCount: number;
          exploitCount: number;
          explorationRate: number;
          avgQualityExploit: number | null;
          avgQualityExplore: number | null;
          avgCriticality: number | null;
          avgQWeight: number | null;
        } = null;
        try {
          const colCheck = db
            .prepare("PRAGMA table_info(routing_outcomes)")
            .all() as Array<{ name: string }>;
          const hasExploration = colCheck.some((c) => c.name === 'exploration');
          if (hasExploration) {
            const totals = db
              .prepare(
                `SELECT
                   COUNT(*) AS total,
                   SUM(CASE WHEN exploration = 1 THEN 1 ELSE 0 END) AS explore,
                   AVG(criticality) AS avgCrit,
                   AVG(q_weight) AS avgQ
                 FROM routing_outcomes
                 WHERE created_at >= datetime('now', '-7 days')`,
              )
              .get() as {
              total: number;
              explore: number | null;
              avgCrit: number | null;
              avgQ: number | null;
            };
            const total = totals.total ?? 0;
            const explore = totals.explore ?? 0;
            const exploit = total - explore;

            const exploitQ = db
              .prepare(
                `SELECT AVG(quality_score) AS avgQ FROM routing_outcomes
                  WHERE exploration = 0 AND ${OBSERVED_ROUTING_OUTCOME_SQL}
                    AND created_at >= datetime('now', '-7 days')`,
              )
              .get() as { avgQ: number | null };
            const exploreQ = db
              .prepare(
                `SELECT AVG(quality_score) AS avgQ FROM routing_outcomes
                  WHERE exploration = 1 AND ${OBSERVED_ROUTING_OUTCOME_SQL}
                    AND created_at >= datetime('now', '-7 days')`,
              )
              .get() as { avgQ: number | null };

            routingStats = {
              totalDecisions: total,
              explorationCount: explore,
              exploitCount: exploit,
              explorationRate: total > 0 ? explore / total : 0,
              avgQualityExploit: exploitQ.avgQ,
              avgQualityExplore: exploreQ.avgQ,
              avgCriticality: totals.avgCrit,
              avgQWeight: totals.avgQ,
            };
          }
        } catch {
          // routing_outcomes missing or pre-ADR-095 schema — skip silently.
        }

        db.close();

        let health: null | {
          overallLastSuccess: string;
          bootedAt: string;
          components: Record<string, {
            lastSuccessAt: string;
            ticksSinceBoot: number;
            successesSinceBoot: number;
            lastError?: { message: string; at: string };
          }>;
        } = null;
        if (raw) {
          try {
            health = safeJsonParse(raw);
          } catch {
            health = null;
          }
        }

        const now = Date.now();
        const verdict = (componentKey: string, c: { lastSuccessAt: string } | undefined) => {
          const threshold = COMPONENT_STALE_THRESHOLDS[componentKey] ?? 600_000;
          if (!c || !c.lastSuccessAt) return 'never-ran';
          const age = now - new Date(c.lastSuccessAt).getTime();
          return age > threshold ? 'stale' : 'live';
        };

        if (options.json) {
          if (!health) {
            printJson({
              overallLastSuccess: null,
              bootedAt: null,
              components: {},
              verdicts: {},
              routingDiversification: routingStats,
              note: 'No loop-health record yet. Workers must run at least once for this to populate.',
            });
            return;
          }
          const verdicts: Record<string, string> = {};
          for (const key of Object.keys(health.components)) {
            verdicts[key] = verdict(key, health.components[key]);
          }
          printJson({ ...health, verdicts, routingDiversification: routingStats });
          return;
        }

        console.log('');
        console.log(chalk.bold('Self-Learning Loop Health'));
        console.log('');

        if (!health) {
          console.log(chalk.dim('  No loop-health record yet.'));
          console.log(chalk.dim('  Workers must run at least once to populate.'));
          console.log(chalk.dim('  Start the daemon: aqe daemon start'));
          // FALL THROUGH (no early return): routing-diversification stats may
          // still be available even when loop-health components haven't ticked
          // yet (e.g., routing happened via hook handlers but daemon-side
          // workers never ran). Operators need both signals visible.
        } else {
          console.log(`  Booted at:           ${chalk.dim(health.bootedAt)}`);
          console.log(`  Last success (any):  ${health.overallLastSuccess || chalk.dim('(none yet)')}`);
          console.log('');
          console.log(chalk.bold('  Components:'));

          const known: Array<['bridge' | 'learningWorker' | 'dreamScheduler', string]> = [
            ['bridge', 'CapturedExperienceBridge'],
            ['learningWorker', 'LearningConsolidationWorker'],
            ['dreamScheduler', 'DreamScheduler'],
          ];

          for (const [key, label] of known) {
            const c = health.components[key];
            const v = verdict(key, c);
            const colored =
              v === 'live'
                ? chalk.green('● live')
                : v === 'stale'
                  ? chalk.yellow('● stale')
                  : chalk.dim('○ never-ran');
            const lastSuccess = c?.lastSuccessAt || chalk.dim('(never)');
            const ticks = c
              ? `${c.successesSinceBoot}/${c.ticksSinceBoot} ticks ok`
              : chalk.dim('no ticks');
            console.log(`    ${label.padEnd(32)} ${colored.padEnd(20)} ${ticks}`);
            console.log(`      ${chalk.dim('last success:')} ${lastSuccess}`);
            if (c?.lastError) {
              console.log(
                `      ${chalk.red('last error:')} ${c.lastError.message} ${chalk.dim('(at ' + c.lastError.at + ')')}`,
              );
            }
          }

          const stale = known.filter(([k, _]) => verdict(k, health.components[k]) === 'stale');
          if (stale.length > 0) {
            console.log('');
            console.log(
              chalk.yellow(
                `  Warning: ${stale.length} component(s) stale — daemon may not be running or the loop is wedged.`,
              ),
            );
          }
        }

        // ADR-095: routing diversification dashboard
        if (routingStats && routingStats.totalDecisions > 0) {
          console.log('');
          console.log(chalk.bold('  Routing diversification (last 7 days):'));
          const ratePct = (routingStats.explorationRate * 100).toFixed(1);
          console.log(
            `    Decisions:           ${routingStats.totalDecisions} (${routingStats.exploitCount} exploit, ${routingStats.explorationCount} explore = ${ratePct}%)`,
          );
          if (routingStats.avgQualityExploit !== null && routingStats.avgQualityExplore !== null) {
            const delta = routingStats.avgQualityExplore - routingStats.avgQualityExploit;
            const deltaStr = delta >= 0 ? chalk.green(`+${delta.toFixed(3)}`) : chalk.red(delta.toFixed(3));
            console.log(
              `    Avg quality:         exploit=${routingStats.avgQualityExploit.toFixed(3)}, explore=${routingStats.avgQualityExplore.toFixed(3)} (Δ ${deltaStr})`,
            );
          }
          if (routingStats.avgCriticality !== null) {
            console.log(
              `    Avg mincut multiplier:  ${routingStats.avgCriticality.toFixed(2)} (1.0=full rate, 0.2=critical-topology dampening)`,
            );
          }
          if (routingStats.avgQWeight !== null && routingStats.avgQWeight > 0) {
            console.log(
              `    Avg Q-weight:        ${routingStats.avgQWeight.toFixed(3)} (0=cold start, ${0.4} max)`,
            );
          }
        }

        console.log('');
        return;
      } catch (error) {
        printError(`loop-health failed: ${error instanceof Error ? error.message : 'unknown'}`);
        throw error;
      }
    });
}

// ============================================================================
// Exports
// ============================================================================

export { initializeLearningSystem } from './learning-helpers.js';
