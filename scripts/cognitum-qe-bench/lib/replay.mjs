// replay.mjs — the replay contract for `regrade.mjs --report` (#1616).
//
// A regrade of a saved run must keep the run's comparison contract: the quality
// bar it was judged by, the qualified fixtures it was judged on (by identity and
// content hash) and so the denominator of every policy. Without that, two
// unchanged inputs can get a different Pareto disposition before any grader
// change matters: a zero bar falls back to 0.8, and a one-sample run is compared
// against all five fixtures of today's corpus.
//
// The bench persists the contract per task (`replayContract`, versioned below,
// schema cognitum-qe.v5). For earlier records it is DERIVED from the evidence
// they did carry (top-level qualityBar, per-sample fixture hashes, the excluded
// and control lists and the qualified count), and checked for consistency.
//
// The recorded contract is checked against the current corpus with the current
// qualification routine BEFORE any completion executes:
//   fixture_missing        a recorded qualified fixture no longer exists
//   fixture_hash_mismatch  it exists under the same ID with different content
//   fixture_not_qualified  it no longer qualifies
// and, when fingerprints were recorded, each stored completion against its
// fingerprint. Drift or inconsistent metadata withholds the comparison (no
// completion executes) unless the caller opts into an EXPLORATORY replay, which
// reports the recorded and the effective contract and never a comparable pick.
// A record without the metadata is replayed against today's corpus for per-row
// diagnostics only: comparison status `unverified`, picks withheld.
//
// Either way the regrade re-executes the stored completions on today's harness:
// it compares scoring rules over the same identified evidence. It does not
// reproduce the historical runtime.
import { contentHash } from './qualify.mjs';

export const REPLAY_CONTRACT_VERSION = 'cognitum-qe.replay.v1';
export const DEFAULT_QUALITY_BAR = 0.8;
export const DEFAULT_PASS_BAR = 0.6;

export const COMPARISON = Object.freeze({
  verified: 'verified', unverified: 'unverified', drifted: 'drifted', inconsistent: 'inconsistent', exploratory: 'exploratory', adHoc: 'ad_hoc',
});
export const DIAG = Object.freeze({
  metadataMissing: 'metadata_missing',
  metadataInconsistent: 'metadata_inconsistent',
  rowOutsideContract: 'row_outside_contract',
  fixtureMissing: 'fixture_missing',
  fixtureHashMismatch: 'fixture_hash_mismatch',
  fixtureNotQualified: 'fixture_not_qualified',
  completionFingerprintMismatch: 'completion_fingerprint_mismatch',
  completionUnrecorded: 'completion_unrecorded',
});
const DRIFT = new Set([DIAG.fixtureMissing, DIAG.fixtureHashMismatch, DIAG.fixtureNotQualified]);

export const REPLAY_KIND = 'rescore-same-evidence';
export const REPLAY_NOTE = 'stored completions re-executed on the current harness: this compares scoring rules over the same identified evidence, it does not reproduce the historical runtime';

/** Fingerprint of a stored completion (sha256, 16 hex). */
export const fingerprint = (text) => contentHash(String(text));

const isBar = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;
const isId = (x) => typeof x === 'string' && x.length > 0;
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

/**
 * The contract the bench persists for one task (P1).
 * @param {{ task: { id: string, fixtureHash?: string, scorer?: object }, qualityBar: number, policies: string[],
 *   assignedIds: string[], qualifiedIds: string[], fixtureHashes: Record<string, string>,
 *   completions: Record<string, Record<string, string>>, revision?: string|null }} p
 */
export function buildReplayContract({ task, qualityBar, policies, assignedIds, qualifiedIds, fixtureHashes, completions, revision = null }) {
  return {
    version: REPLAY_CONTRACT_VERSION, task: task.id, qualityBar, policies: [...policies],
    assignedIds: [...assignedIds], qualifiedIds: [...qualifiedIds],
    fixtureSetHash: task.fixtureHash ?? null, fixtureHashes: { ...fixtureHashes },
    completions, sourceRevision: revision, scorer: task.scorer ?? null,
  };
}

/**
 * Normalize a run-record into the replay contract of one task.
 * @returns {{ source: 'recorded'|'derived'|'missing', contract: object|null, diagnostics: object[] }}
 */
export function contractFromReport(report, taskId = 'test-generation') {
  const entry = (Array.isArray(report?.perTask) ? report.perTask : []).find((t) => t?.task === taskId);
  const rc = entry?.replayContract;
  const out = rc != null ? recordedContract(rc, entry) : derivedContract(report, entry);
  if (out.contract) out.diagnostics.push(...rowDiagnostics(out.contract, entry));
  return out;
}

function recordedContract(rc, entry) {
  const bad = (detail) => ({ source: 'recorded', contract: null, diagnostics: [{ code: DIAG.metadataInconsistent, detail }] });
  if (!isObj(rc)) return bad('replayContract is not an object');
  if (rc.version !== REPLAY_CONTRACT_VERSION) return bad(`unknown replayContract version ${JSON.stringify(rc.version)} (this regrade reads ${REPLAY_CONTRACT_VERSION})`);
  const problems = [];
  if (!isBar(rc.qualityBar)) problems.push(`qualityBar ${JSON.stringify(rc.qualityBar)} is not a number in [0, 1]`);
  if (!Array.isArray(rc.qualifiedIds) || !rc.qualifiedIds.every(isId)) problems.push('qualifiedIds is not an array of non-empty strings');
  else if (new Set(rc.qualifiedIds).size !== rc.qualifiedIds.length) problems.push('qualifiedIds repeats an ID');
  if (!Array.isArray(rc.policies) || !rc.policies.every(isId)) problems.push('policies is not an array of non-empty strings');
  if (!isObj(rc.fixtureHashes)) problems.push('fixtureHashes is not an object');
  else if (Array.isArray(rc.qualifiedIds)) for (const id of rc.qualifiedIds) if (!isId(rc.fixtureHashes[id])) problems.push(`no fixture hash for qualified ${JSON.stringify(id)}`);
  if (rc.completions != null && !isObj(rc.completions)) problems.push('completions is not an object');
  if (!problems.length && typeof entry?.counts?.qualified === 'number' && entry.counts.qualified !== rc.qualifiedIds.length) {
    problems.push(`counts.qualified ${entry.counts.qualified} != ${rc.qualifiedIds.length} qualifiedIds`);
  }
  if (problems.length) return bad(`replayContract: ${problems.join('; ')}`);
  return { source: 'recorded', contract: rc, diagnostics: [] };
}

// v2–v4 records carry the evidence, not the contract: derive it and check it adds up.
function derivedContract(report, entry) {
  const missing = [];
  if (!entry) missing.push('perTask entry');
  if (!isBar(report?.qualityBar)) missing.push('qualityBar');
  const hashes = entry?.fixture?.samples;
  if (!isObj(hashes) || !Object.keys(hashes).length) missing.push('fixture.samples');
  if (typeof entry?.counts?.qualified !== 'number') missing.push('counts.qualified');
  if (!Array.isArray(entry?.excluded)) missing.push('excluded');
  if (!Array.isArray(entry?.controls)) missing.push('controls');
  if (missing.length) {
    return { source: 'missing', contract: null, diagnostics: [{ code: DIAG.metadataMissing, fields: missing,
      detail: `record has no replay contract and lacks ${missing.join(', ')}: the original bar and qualified fixtures cannot be established` }] };
  }
  const assignedIds = Object.keys(hashes);
  const outside = new Set([...entry.excluded, ...entry.controls].map((x) => x?.sampleId));
  const qualifiedIds = assignedIds.filter((id) => !outside.has(id));
  const problems = [];
  if (qualifiedIds.length !== entry.counts.qualified) problems.push(`${qualifiedIds.length} hashed fixtures are neither excluded nor controls, but counts.qualified is ${entry.counts.qualified}`);
  if (typeof entry.counts.assigned === 'number' && entry.counts.assigned !== assignedIds.length) problems.push(`counts.assigned ${entry.counts.assigned} != ${assignedIds.length} hashed fixtures`);
  if (!Object.values(hashes).every(isId)) problems.push('a fixture hash is not a non-empty string');
  if (problems.length) return { source: 'derived', contract: null, diagnostics: [{ code: DIAG.metadataInconsistent, detail: problems.join('; ') }] };
  return {
    source: 'derived', diagnostics: [],
    contract: {
      version: null, derivedFrom: report.schemaVersion ?? null, task: entry.task, qualityBar: report.qualityBar,
      policies: Object.keys(entry.perPolicy || {}), assignedIds, qualifiedIds,
      fixtureSetHash: entry.fixture.hash ?? null, fixtureHashes: hashes, completions: null,
      sourceRevision: report.benchmarkRevision ?? null, scorer: report.graders?.mutation ? { id: report.graders.mutation } : null,
    },
  };
}

// Every row must belong to a recorded policy and a recorded qualified fixture.
function rowDiagnostics(contract, entry) {
  const out = [];
  const ids = new Set(contract.qualifiedIds);
  const policies = new Set(contract.policies);
  for (const [policy, a] of Object.entries(entry?.perPolicy || {})) {
    if (!policies.has(policy)) out.push({ code: DIAG.metadataInconsistent, policy, detail: `policy ${JSON.stringify(policy)} has rows but is not in the contract` });
    for (const row of a?.rows || []) {
      if (!ids.has(row?.sampleId)) out.push({ code: DIAG.rowOutsideContract, policy, sampleId: row?.sampleId ?? null, detail: 'row for a fixture outside the recorded qualified set' });
    }
  }
  return out;
}

/**
 * Check the contract against the CURRENT corpus with the current qualification
 * routine (executes fixture code only, never a completion), and each stored
 * completion against its recorded fingerprint.
 * @returns {{ diagnostics: object[], samples: object[], currentHashes: Record<string, string> }}
 *   `samples` are the recorded qualified fixtures that exist and still qualify, in recorded order.
 */
export function verifyContract(contract, task, completions = []) {
  const diagnostics = [];
  const byId = new Map(task.samples.map((s) => [s.id, s]));
  for (const id of contract.qualifiedIds) if (!byId.has(id)) diagnostics.push({ code: DIAG.fixtureMissing, sampleId: id, detail: 'recorded qualified fixture is not in the current corpus' });
  const present = contract.qualifiedIds.filter((id) => byId.has(id));
  const results = new Map(task.qualify(present.map((id) => byId.get(id))).map((q) => [q.id, q]));
  const currentHashes = {};
  const samples = [];
  for (const id of present) {
    const q = results.get(id);
    currentHashes[id] = q?.hash ?? null;
    if (q?.hash !== contract.fixtureHashes[id]) diagnostics.push({ code: DIAG.fixtureHashMismatch, sampleId: id, recorded: contract.fixtureHashes[id], current: q?.hash ?? null, detail: 'fixture content changed under the same ID' });
    if (!q?.qualified) diagnostics.push({ code: DIAG.fixtureNotQualified, sampleId: id, reason: q?.reason ?? null, detail: q?.detail ?? 'fixture no longer qualifies' });
    else samples.push(q.sample);
  }
  if (contract.completions) {
    const ids = new Set(contract.qualifiedIds);
    for (const c of completions) {
      if (typeof c?.policy !== 'string' || !ids.has(c.sampleId) || typeof c.text !== 'string') continue;
      const recorded = contract.completions[c.policy]?.[c.sampleId];
      if (recorded == null) diagnostics.push({ code: DIAG.completionUnrecorded, policy: c.policy, sampleId: c.sampleId, source: c.source ?? null, detail: 'stored completion has no recorded fingerprint' });
      else if (recorded !== fingerprint(c.text)) diagnostics.push({ code: DIAG.completionFingerprintMismatch, policy: c.policy, sampleId: c.sampleId, source: c.source ?? null, detail: 'stored completion text differs from the one the run graded' });
    }
  }
  return { diagnostics, samples, currentHashes };
}

/** Comparison status from the diagnostics: drift (fixtures) or inconsistency (metadata, rows, completions). */
export function comparisonStatus(contract, diagnostics) {
  if (!contract) return diagnostics.some((d) => d.code === DIAG.metadataInconsistent) ? COMPARISON.inconsistent : COMPARISON.unverified;
  if (diagnostics.some((d) => !DRIFT.has(d.code))) return COMPARISON.inconsistent;
  if (diagnostics.length) return COMPARISON.drifted;
  return COMPARISON.verified;
}

/** The part of a contract worth printing next to the effective one. */
export function contractView(c) {
  if (!c) return null;
  return {
    version: c.version, ...(c.derivedFrom !== undefined ? { derivedFrom: c.derivedFrom } : {}), qualityBar: c.qualityBar,
    passBar: passBarOf(c), policies: c.policies, qualified: c.qualifiedIds.length, qualifiedIds: c.qualifiedIds,
    fixtureHashes: Object.fromEntries(c.qualifiedIds.map((id) => [id, c.fixtureHashes[id] ?? null])),
    fixtureSetHash: c.fixtureSetHash, completionFingerprints: c.completions ? 'recorded' : 'not recorded',
    sourceRevision: c.sourceRevision, scorer: c.scorer,
  };
}

/** The per-row pass bar the run used (the scorer's), or the grader default. */
export const passBarOf = (c) => (isBar(c?.scorer?.passBar) ? c.scorer.passBar : DEFAULT_PASS_BAR);
export const qualityBarOf = (report) => (isBar(report?.qualityBar) ? report.qualityBar : DEFAULT_QUALITY_BAR);
