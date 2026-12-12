/**
 * #1585: what the native RVF store does when `ingest()` gets an id it already
 * holds. Writers such as RvfPatternStore.store() ingest an existing id again
 * on update, and reconcile relies on has()/delete() around it, so the
 * behaviour is pinned here against the real @ruvector/rvf-node binding.
 *
 * Measured with @ruvector/rvf-node 0.1.8: the second ingest REPLACES the
 * vector. The id keeps one entry (totalVectors unchanged), the old vector is
 * no longer found, the new one is, and that survives close/reopen.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createRvfStore,
  isRvfNativeAvailable,
  openRvfStore,
  type RvfNativeAdapter,
} from '../../../../src/integrations/ruvector/rvf-native-adapter';

const DIM = 32;

function axis(i: number): Float32Array {
  const v = new Float32Array(DIM);
  v[i % DIM] = 1;
  return v;
}

describe.skipIf(!isRvfNativeAvailable())('native RVF ingest of an id the store already holds (#1585)', () => {
  let dir: string;
  let store: RvfNativeAdapter | undefined;

  afterEach(() => {
    try { store?.close(); } catch { /* already closed */ }
    store = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  function seeded(path: string): RvfNativeAdapter {
    const s = createRvfStore(path, DIM);
    // Neighbours so the old vector of 'target' is not trivially the only hit.
    const entries = Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, vector: axis(i + 2) }));
    s.ingest([...entries, { id: 'target', vector: axis(0) }]);
    return s;
  }

  for (const withMetadata of [false, true]) {
    it(`replaces the vector and keeps one entry (metadata: ${withMetadata})`, () => {
      dir = mkdtempSync(join(tmpdir(), 'aqe-1585-ingest-'));
      const path = join(dir, 'patterns.rvf');
      store = seeded(path);
      expect(store.status().totalVectors).toBe(21);

      const result = store.ingest([{
        id: 'target',
        vector: axis(1),
        ...(withMetadata ? { metadata: { tableName: 'qe_pattern_embeddings', spaceId: 's2' } } : {}),
      }]);
      expect(result).toEqual({ accepted: 1, rejected: 0 });

      const check = (s: RvfNativeAdapter) => {
        expect(s.status().totalVectors).toBe(21);
        expect(s.has('target')).toBe(true);
        const newHit = s.search(axis(1), 3);
        expect(newHit[0]).toMatchObject({ id: 'target', distance: expect.closeTo(0, 5) });
        const oldHit = s.search(axis(0), 30).find((r) => r.id === 'target');
        // The old vector is gone: 'target' is found only at its new position.
        expect(oldHit?.distance).toBeGreaterThan(0.5);
        expect(s.search(axis(0), 30).filter((r) => r.id === 'target')).toHaveLength(1);
      };
      check(store);

      store.close();
      store = openRvfStore(path);
      check(store);
    });
  }
});
