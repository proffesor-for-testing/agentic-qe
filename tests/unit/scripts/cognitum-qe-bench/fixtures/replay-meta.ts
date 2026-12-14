/**
 * Run-record metadata for hand-built `--report` inputs (#1616): what a real
 * cognitum-qe.v4 test-generation entry carries next to its rows (top-level
 * qualityBar; per-sample fixture hashes, counts, excluded and controls), taken
 * from the CURRENT corpus, so a regrade can derive and verify its replay
 * contract. Without it a record is `unverified` and its picks are withheld.
 */
// @ts-expect-error — .mjs bench module has no type declarations
import { makeTestGenerationTask } from '../../../../../scripts/cognitum-qe-bench/corpus/test-generation.mjs';

type Q = { id: string; hash: string; qualified: boolean };
const task = makeTestGenerationTask();
const qualified: Q[] = task.qualify(task.samples).filter((q: Q) => q.qualified);

/** The v4 entry fields for a run assigned `sampleIds` (default: every qualified fixture). */
export function v4Entry(sampleIds: string[] = qualified.map((q) => q.id)) {
  const hashes = Object.fromEntries(sampleIds.map((id) => [id, (qualified.find((q) => q.id === id) as Q).hash]));
  return {
    fixture: { hash: task.fixtureHash, samples: hashes },
    counts: { assigned: sampleIds.length, qualified: sampleIds.length, excluded: 0, controls: 0 },
    excluded: [], controls: [],
  };
}

/** A v4-shaped record around `perPolicy`, assigned `sampleIds`, judged at `qualityBar`. */
export function v4Record(perPolicy: object, { sampleIds, qualityBar = 0.8, schemaVersion = 'cognitum-qe.v4' }: { sampleIds?: string[]; qualityBar?: number; schemaVersion?: string } = {}) {
  return { schemaVersion, qualityBar, perTask: [{ task: 'test-generation', ...v4Entry(sampleIds), perPolicy }] };
}
