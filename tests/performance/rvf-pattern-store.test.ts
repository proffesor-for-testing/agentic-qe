/**
 * Benchmark: RvfPatternStore with REAL @ruvector/rvf-node native backend
 *
 * Measures actual user-facing performance with disk-backed HNSW. These wall-clock
 * limits run without V8 coverage in the required Performance Gates CI job:
 * 1. Cold-start time (open .rvf file + index ready)
 * 2. Ingest throughput (patterns/second to native HNSW)
 * 3. Search latency p50/p95 (native SIMD-accelerated queries)
 *
 * Run: npx vitest run tests/performance/rvf-pattern-store.test.ts
 */

import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, unlinkSync, mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { RvfPatternStore } from '../../src/learning/rvf-pattern-store.js';
import {
  createRvfStore,
  isRvfNativeAvailable,
} from '../../src/integrations/ruvector/rvf-native-adapter.js';
import type { QEPattern } from '../../src/learning/qe-patterns.js';

// ============================================================================
// Helpers
// ============================================================================

// Use a run-specific location. A fixed project-relative path lets interrupted
// or concurrent benchmark runs reopen stale native state and inflate counts.
const BENCH_DIR = join(tmpdir(), `aqe-rvf-bench-${process.pid}-${Date.now()}`);
const RVF_PATH = join(BENCH_DIR, 'bench-patterns.rvf');
const DIM = 384;
const TEST_SPACE_ID = 'benchmark-runtime-embedding-space';

function cleanupBenchFiles(): void {
  for (const ext of ['', '.idmap.json', '.space.json']) {
    const p = `${RVF_PATH}${ext}`;
    if (existsSync(p)) unlinkSync(p);
  }
}

function randomEmbedding(): number[] {
  return Array.from({ length: DIM }, () => Math.random() - 0.5);
}

function makePattern(idx: number): QEPattern {
  return {
    id: `bench-${idx}`,
    patternType: 'test-template',
    qeDomain: 'test-generation',
    domain: 'test-generation',
    name: `Bench Pattern ${idx}`,
    description: `Benchmark pattern number ${idx} for performance testing`,
    confidence: 0.5 + Math.random() * 0.5,
    usageCount: Math.floor(Math.random() * 20),
    successRate: 0.7 + Math.random() * 0.3,
    qualityScore: 0.6 + Math.random() * 0.3,
    context: { tags: ['bench'] },
    template: { type: 'code', content: 'bench()', variables: [] },
    embedding: randomEmbedding(),
    tier: 'short-term',
    createdAt: new Date(),
    lastUsedAt: new Date(),
    successfulUses: 3,
    reusable: false,
    reuseCount: 0,
    averageTokenSavings: 0,
  } as QEPattern;
}

// ============================================================================
// Real Native Benchmarks
// ============================================================================

describe('RvfPatternStore — Real Native Benchmarks', () => {
  const nativeAvailable = isRvfNativeAvailable();

  afterAll(() => {
    cleanupBenchFiles();
  });

  it('should have @ruvector/rvf-node native binary available', () => {
    expect(nativeAvailable).toBe(true);
  });

  it.runIf(nativeAvailable)('cold-start: open/create .rvf file', async () => {
    cleanupBenchFiles();
    if (!existsSync(BENCH_DIR)) mkdirSync(BENCH_DIR, { recursive: true });

    const openFresh = async (rvfPath: string): Promise<number> => {
      for (const ext of ['', '.idmap.json', '.space.json']) {
        if (existsSync(`${rvfPath}${ext}`)) unlinkSync(`${rvfPath}${ext}`);
      }
      const start = performance.now();
      const store = new RvfPatternStore(
        (path, dim) => createRvfStore(path, dim),
        { rvfPath, base: undefined as any, embeddingSpaceId: TEST_SPACE_ID },
      );
      await store.initialize();
      const elapsed = performance.now() - start;
      await store.dispose();
      return elapsed;
    };

    // #1586: the first open in a process also pays one-time process costs
    // (native and module initialisation). On shared CI runners that single
    // sample ranged from 700 to 1300 ms while later opens took a few tens of
    // ms, so it is reported and only held to a loose bound that still catches
    // a pathological regression.
    const firstOpenMs = await openFresh(join(BENCH_DIR, 'cold-first.rvf'));

    // The per-store cost of creating a new .rvf file is the median of several
    // fresh files opened after that first one.
    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      samples.push(await openFresh(i === 0 ? RVF_PATH : join(BENCH_DIR, `cold-${i}.rvf`)));
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)];

    console.log(
      `[REAL BENCH] Cold-start (create new .rvf): first-in-process=${firstOpenMs.toFixed(2)}ms ` +
      `median of ${samples.length}=${medianMs.toFixed(2)}ms ` +
      `samples=[${samples.map((s) => s.toFixed(1)).join(', ')}]`,
    );

    for (const name of ['cold-first.rvf', 'cold-1.rvf', 'cold-2.rvf', 'cold-3.rvf', 'cold-4.rvf']) {
      for (const ext of ['', '.idmap.json', '.space.json']) {
        const p = join(BENCH_DIR, `${name}${ext}`);
        if (existsSync(p)) unlinkSync(p);
      }
    }

    // Creating a new .rvf file should be fast (no index to rebuild)
    expect(medianMs).toBeLessThan(500);
    expect(firstOpenMs).toBeLessThan(5000);
  });

  it.runIf(nativeAvailable)('ingest 1000 patterns into native HNSW', async () => {
    cleanupBenchFiles();
    if (!existsSync(BENCH_DIR)) mkdirSync(BENCH_DIR, { recursive: true });

    const store = new RvfPatternStore(
      (path, dim) => createRvfStore(path, dim),
      { rvfPath: RVF_PATH, base: undefined as any, embeddingSpaceId: TEST_SPACE_ID },
    );
    await store.initialize();

    const PATTERN_COUNT = 1000;
    const patterns = Array.from({ length: PATTERN_COUNT }, (_, i) => makePattern(i));

    const start = performance.now();
    for (const p of patterns) {
      await store.store(p);
    }
    const ingestMs = performance.now() - start;
    const throughput = PATTERN_COUNT / (ingestMs / 1000);

    console.log(
      `[REAL BENCH] Ingest ${PATTERN_COUNT} patterns: ${ingestMs.toFixed(2)}ms ` +
      `(${throughput.toFixed(0)} patterns/sec)`,
    );

    const stats = await store.getStats();
    console.log(`[REAL BENCH] RVF status: ${stats.hnswStats.vectorCount} vectors, ${stats.hnswStats.indexSizeBytes} bytes`);

    // totalPatterns is the shared SQLite source-of-truth count. This
    // benchmark measures the isolated native RVF index created above.
    expect(stats.hnswStats.vectorCount).toBe(PATTERN_COUNT);
    expect(ingestMs).toBeLessThan(10000); // generous limit for CI

    await store.dispose();
  });

  it.runIf(nativeAvailable)('ingest + search latency with 1000 patterns in same session', async () => {
    cleanupBenchFiles();
    if (!existsSync(BENCH_DIR)) mkdirSync(BENCH_DIR, { recursive: true });

    const store = new RvfPatternStore(
      (path, dim) => createRvfStore(path, dim),
      { rvfPath: join(BENCH_DIR, 'search-bench.rvf'), base: undefined as any, embeddingSpaceId: TEST_SPACE_ID },
    );
    await store.initialize();

    // Ingest 1000 patterns
    const PATTERN_COUNT = 1000;
    const patternMap = new Map<string, QEPattern>();
    for (let i = 0; i < PATTERN_COUNT; i++) {
      const p = makePattern(i);
      patternMap.set(p.id, p);
      await store.store(p);
    }

    // Attach mock sqlite for metadata resolution
    (store as any).sqliteStore = {
      getPattern: (id: string) => patternMap.get(id) ?? null,
    };

    // Run 100 search queries and measure latency
    const latencies: number[] = [];
    for (let i = 0; i < 100; i++) {
      const query = randomEmbedding();
      const start = performance.now();
      const result = await store.search(query, { limit: 10, embeddingSpaceId: TEST_SPACE_ID });
      latencies.push(performance.now() - start);

      if (i === 0 && result.success) {
        console.log(`[REAL BENCH] First search returned ${result.value.length} results`);
      }
    }

    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)];
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    const avg = latencies.reduce((s, l) => s + l, 0) / latencies.length;

    console.log(
      `[REAL BENCH] Search (${PATTERN_COUNT} patterns): avg=${avg.toFixed(2)}ms ` +
      `p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms`,
    );

    expect(p95).toBeLessThan(50);

    await store.dispose();
    // Cleanup
    for (const ext of ['', '.idmap.json', '.space.json']) {
      const p = join(BENCH_DIR, `search-bench.rvf${ext}`);
      if (existsSync(p)) unlinkSync(p);
    }
  }, 30_000); // Setup ingests 1000 patterns; the separate ingest test enforces its 10s bound.

});
