/**
 * Brain CLI Commands
 *
 * Exported functions for brain export/import that can be wired into
 * the CLI command registry. These are thin wrappers around the core
 * brain-exporter module, handling database connection lifecycle.
 *
 * Supports two formats:
 *   - 'rvf'  — Single portable .rvf file (native @ruvector/rvf-node)
 *   - 'jsonl' — JSONL directory format (fallback, no native dependency)
 */

import { existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { openDatabase } from '../shared/safe-db.js';
import {
  exportBrain as coreExportBrain,
  importBrain as coreImportBrain,
  brainInfo as coreBrainInfo,
  type BrainExportManifest,
  type BrainExportOptions,
  type BrainImportOptions,
  type BrainImportResult,
} from '../integrations/ruvector/brain-exporter.js';
import {
  exportBrainToRvf,
  importBrainFromRvf,
  brainInfoFromRvf,
  isRvfAvailable,
  type RvfBrainManifest,
  type RvfBrainImportResult,
} from '../integrations/ruvector/brain-rvf-exporter.js';
import type { RichnessPolicy, ShrinkAckVerdict } from '../integrations/ruvector/brain-rvf-richness.js';
import {
  diffBrains,
  type BrainDiffOptions,
  type BrainDiffResult,
} from '../integrations/ruvector/brain-diff.js';
import {
  searchBrain,
  type BrainSearchOptions,
  type BrainSearchResult,
} from '../integrations/ruvector/brain-search.js';
import { createWitnessChain } from '../audit/witness-chain.js';
import { backfillWitnessChain } from '../audit/witness-backfill.js';
import { getDefaultWitnessKeyManager } from '../audit/witness-key-manager.js';

/** Unified manifest type covering both formats */
export type BrainManifest = BrainExportManifest | RvfBrainManifest;

/** Unified import result type */
export type BrainImportResultUnified = BrainImportResult | RvfBrainImportResult;

/**
 * Export the QE brain state.
 *
 * When format is 'rvf' (default when native available), creates a single
 * portable .rvf file. Falls back to 'jsonl' directory format when the
 * native binding is unavailable.
 */
export async function exportBrain(
  dbPath: string,
  options: BrainExportOptions & {
    format?: string;
    allowOverwriteRicher?: boolean;
    compareWithPath?: string;
    richnessPolicy?: RichnessPolicy;
    shrinkAck?: unknown;
    onShrinkAck?: (verdict: ShrinkAckVerdict) => void;
  }
): Promise<BrainManifest> {
  const format = resolveFormat(options.format);

  if (format === 'rvf') {
    const db = openDatabase(dbPath, { readonly: true });
    try {
      return exportBrainToRvf(db, {
        outputPath: options.outputPath,
        domains: options.domains,
        allowOverwriteRicher: options.allowOverwriteRicher,
        compareWithPath: options.compareWithPath,
        richnessPolicy: options.richnessPolicy,
        shrinkAck: options.shrinkAck,
        onShrinkAck: options.onShrinkAck,
      }, dbPath);
    } finally {
      db.close();
    }
  }

  // JSONL fallback
  const db = openDatabase(dbPath, { readonly: true });
  try {
    return coreExportBrain(db, options, dbPath);
  } finally {
    db.close();
  }
}

/**
 * Import a brain export into a target database.
 *
 * Auto-detects format based on file extension:
 *   - .rvf → RVF format
 *   - directory → JSONL format
 */
export async function importBrain(
  dbPath: string,
  containerPath: string,
  options: BrainImportOptions & { format?: string }
): Promise<BrainImportResultUnified> {
  const format = detectImportFormat(containerPath, options.format);

  if (format === 'rvf') {
    const db = openImportTarget(dbPath, options.dryRun);
    try {
      return importBrainFromRvf(db, containerPath, {
        mergeStrategy: options.mergeStrategy,
        dryRun: options.dryRun,
      });
    } finally {
      db.close();
    }
  }

  // JSONL fallback
  const db = openImportTarget(dbPath, options.dryRun);
  try {
    return coreImportBrain(db, containerPath, options);
  } finally {
    db.close();
  }
}

/**
 * Open the import target (#1627). A project without .agentic-qe/ yet gets the
 * directory, so a brain can be restored into a new project. A dry run never
 * creates anything: with no database file it previews against an empty
 * in-memory one.
 */
function openImportTarget(dbPath: string, dryRun?: boolean): ReturnType<typeof openDatabase> {
  if (dryRun && !existsSync(dbPath)) return openDatabase(':memory:');
  mkdirSync(dirname(dbPath), { recursive: true });
  return openDatabase(dbPath);
}

/**
 * Read manifest/info from a brain export.
 *
 * Auto-detects format based on path.
 */
export async function brainInfo(
  containerPath: string,
  format?: string
): Promise<BrainManifest> {
  const resolvedFormat = detectImportFormat(containerPath, format);

  if (resolvedFormat === 'rvf') {
    return brainInfoFromRvf(containerPath);
  }

  return coreBrainInfo(containerPath);
}

// ============================================================================
// Diff
// ============================================================================

/**
 * Compare two brain exports and return a structured diff.
 *
 * Works for both JSONL and RVF exports at the manifest level; record-level
 * added/removed/changed is only available when both sides are JSONL.
 */
export async function brainDiff(
  pathA: string,
  pathB: string,
  options: BrainDiffOptions = {},
): Promise<BrainDiffResult> {
  return diffBrains(pathA, pathB, options);
}

// ============================================================================
// Search
// ============================================================================

/**
 * Filtered search over a JSONL brain export. Domain/pattern-type/date-range
 * filters plus an optional substring query on name + description.
 */
export async function brainSearch(
  inputPath: string,
  options: BrainSearchOptions = {},
): Promise<BrainSearchResult> {
  return searchBrain(inputPath, options);
}

// ============================================================================
// Witness Backfill
// ============================================================================

export interface WitnessBackfillResult {
  created: number;
  skipped: number;
}

/**
 * Retroactively create witness chain entries for existing patterns
 * that predate the witness chain feature.
 */
export async function witnessBackfill(
  dbPath: string,
): Promise<WitnessBackfillResult> {
  const db = openDatabase(dbPath);
  try {
    const chain = createWitnessChain(db, getDefaultWitnessKeyManager());
    await chain.initialize();
    return backfillWitnessChain(db, chain);
  } finally {
    db.close();
  }
}

// ============================================================================
// Format resolution
// ============================================================================

/**
 * Resolve export format. Defaults to 'rvf' if native is available.
 */
function resolveFormat(format?: string): 'rvf' | 'jsonl' {
  if (format === 'jsonl') return 'jsonl';
  if (format === 'rvf') {
    if (!isRvfAvailable()) {
      throw new Error(
        'RVF format requested but @ruvector/rvf-node is not available on this platform. ' +
        'Use --format jsonl instead.'
      );
    }
    return 'rvf';
  }
  // Default: prefer RVF if available
  return isRvfAvailable() ? 'rvf' : 'jsonl';
}

/**
 * Detect import format from file path or explicit option.
 */
function detectImportFormat(path: string, format?: string): 'rvf' | 'jsonl' {
  if (format === 'rvf') return 'rvf';
  if (format === 'jsonl') return 'jsonl';

  // Auto-detect from file extension
  if (path.endsWith('.rvf')) return 'rvf';

  // Default to jsonl (directory)
  return 'jsonl';
}
