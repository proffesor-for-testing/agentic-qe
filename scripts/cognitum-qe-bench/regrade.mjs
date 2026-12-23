#!/usr/bin/env node
// regrade.mjs — regrade FROZEN test-generation completions offline (#1529 P1).
//
// Compares the pre-#1529 index+name join with the stable-identity join on the
// same child executions. Never calls a model and never spends.
//
//   node scripts/cognitum-qe-bench/regrade.mjs                     built-in frozen set
//   node scripts/cognitum-qe-bench/regrade.mjs --report run.json   rows stored with --keep-completions
//   node scripts/cognitum-qe-bench/regrade.mjs --completions c.json  [{ sampleId, text, policy?, label? }]
//   add --json to print the full machine-readable result
//   add --exploratory to replay a --report whose contract does not hold (#1616)
//
// #1536: both inputs pass the library preflight before anything executes. A
// repeated (policy, qualified sample) row — identical or conflicting — rejects
// the input: exit 2, a diagnostic naming the rows, and no pick.
//
// #1616: a --report is replayed under the run's comparison contract (its
// quality bar, its qualified fixtures as the denominator), checked against the
// current corpus before any completion executes. Fixture drift or inconsistent
// metadata: exit 3, a machine-readable diagnostic, nothing executed — unless
// --exploratory, which replays on the effective contract and shows both. A
// record without the metadata gets per-row diagnostics and withheld picks
// (comparison status `unverified`).
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTestGenerationTask, FIXTURES } from './corpus/test-generation.mjs';
import { regradeCompletions, frozenCompletions, completionsFromArray, completionsFromReport, reportCostWarning, invalidCosts, replayReport, RegradeInputError } from './lib/regrade.mjs';
import { COMPARISON } from './lib/replay.mjs';

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const asJson = argv.includes('--json');
const exploratory = argv.includes('--exploratory');

const source = opt('--report') ?? opt('--completions') ?? 'built-in frozen set';

const task = makeTestGenerationTask();
let result;
try {
  const report = opt('--report');
  if (report) {
    const rec = JSON.parse(readFileSync(report, 'utf8'));
    const warning = reportCostWarning(rec); // stderr, so a --json stdout stays parseable
    if (warning) console.error(`⚠ ${warning}`);
    // #1525: a negative, non-finite or non-numeric cost is unpriced, never cheap. stderr keeps --json stdout clean.
    warnInvalidCosts(completionsFromReport(rec));
    result = replayReport({ report: rec, task, exploratory, currentRevision: gitRevision() });
    if (result.refused) {
      // exitCode instead of process.exit(), as below: a piped stdout must drain.
      process.exitCode = 3;
      if (asJson) console.log(JSON.stringify({ status: 'contract_mismatch', source, comparison: result.comparison }, null, 2));
      else printRefusal(result.comparison);
      result = null;
    }
  } else {
    const file = opt('--completions');
    const completions = file ? completionsFromArray(JSON.parse(readFileSync(file, 'utf8'))) : frozenCompletions(FIXTURES);
    warnInvalidCosts(completions);
    const samples = task.qualify(task.samples).filter((q) => q.qualified).map((q) => q.sample);
    result = regradeCompletions({ samples, completions });
    // No recorded run behind this input: an ad-hoc comparison on today's corpus.
    result.comparison = { status: COMPARISON.adHoc, comparable: null, recorded: null, effective: { qualityBar: 0.8, qualified: samples.length, qualifiedIds: samples.map((s) => s.id) } };
  }
} catch (e) {
  if (!(e instanceof RegradeInputError)) throw e;
  if (asJson) console.log(JSON.stringify({ status: 'rejected', code: e.code, source, message: e.message, duplicates: e.duplicates, problems: e.problems }, null, 2));
  else console.error(`regrade · ${source} · ${e.message}`);
  // exitCode instead of process.exit(): exit() can cut off a piped stdout
  // (e.g. `--json | consumer`) at the 64 KB pipe buffer before it drains.
  process.exitCode = 2;
}

function warnInvalidCosts(completions) {
  for (const b of invalidCosts(completions)) console.error(`⚠ ${b.source}: ${b.field} ${JSON.stringify(b.value)} is not a finite number >= 0; read as unpriced (#1525)`);
}

function gitRevision() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirname(fileURLToPath(import.meta.url)), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null; }
  catch { return null; }
}

function printDiagnostics(c) {
  for (const d of c.diagnostics) console.log(`  ${d.code}${d.policy ? ` ${d.policy}` : ''}${d.sampleId ? ` ${d.sampleId}` : ''}: ${d.detail}${d.recorded ? ` (recorded ${d.recorded}, current ${d.current})` : ''}`);
}

function printContract(label, k) {
  if (!k) { console.log(`  ${label}: none`); return; }
  console.log(`  ${label}: bar ${k.qualityBar} · pass bar ${k.passBar} · qualified ${k.qualified} [${k.qualifiedIds.join(', ')}]${k.policies ? ` · policies ${k.policies.join(',')}` : ''}`
    + `${k.scorer ? ` · scorer ${k.scorer.id}` : ''}${k.scorers ? ` · scorers recorded ${k.scorers.recorded?.id ?? 'unknown'} / legacy ${k.scorers.legacy} / current ${k.scorers.current}` : ''}`
    + `${k.sourceRevision ? ` · revision ${k.sourceRevision.slice(0, 12)}` : ''}`);
}

function printRefusal(c) {
  console.error(`regrade · ${source} · comparison ${c.status}: ${c.decision}`);
  console.log(`comparison ${c.status} (contract ${c.contractSource})`);
  printDiagnostics(c);
  printContract('recorded', c.recorded);
}

if (result && asJson) console.log(JSON.stringify(result, null, 2));
else if (result) printTable(result);

function printTable(result) {
const c = result.comparison;
if (c && c.status !== COMPARISON.adHoc) {
  console.log(`comparison ${c.status}${c.exploratoryFrom ? ` (from ${c.exploratoryFrom})` : ''} · ${c.decision}`);
  printDiagnostics(c);
  printContract('recorded ', c.recorded);
  printContract('effective', c.effective);
  console.log(`  ${c.note}`);
  for (const m of result.summary.missingCompletions ?? []) console.log(`  missing completion ${m.policy}/${m.sampleId}${m.recordedRow ? ` (recorded row: ${m.recordedRow.scored ? 'scored' : `unscored, ${m.recordedRow.reason}`})` : ' (no recorded row)'}: in the denominator, not in the support`);
}
const d = (g) => `${g.score == null ? 'n/a' : g.score.toFixed(2)}/${g.pass ?? '-'} ${g.scored ? '' : '(unscored) '}${g.outcome}`;
console.log(`regrade · ${source} · ${result.graders.legacy} vs ${result.graders.current}`);
console.log('fixture      completion      legacy(score/pass)        current(score/pass)       changed dispositions');
for (const r of result.rows) {
  if (r.skipped) { console.log(`${r.sampleId.padEnd(12)} ${String(r.label).padEnd(15)} skipped: ${r.skipped}`); continue; }
  const ch = [r.lifecycle ? `lifecycle:${Object.keys(r.lifecycle.issues).join('+')}` : '', ...r.changes.map((c) => `${c.id}:${c.from}→${c.to}`)].filter(Boolean).join(' ');
  console.log(`${r.sampleId.padEnd(12)} ${String(r.label).padEnd(15)} ${d(r.legacy).padEnd(25)} ${d(r.current).padEnd(25)} ${ch}`);
}
const s = result.summary;
console.log(`\nrows ${s.regraded}/${s.completions} regraded · ${s.changedRows} changed`);
for (const k of ['legacy', 'current']) console.log(`${k.padEnd(8)} scored ${s[k].scored} · passes ${s[k].passes} · killed ${s[k].killed}/${s[k].qualifiedMutants} qualified mutants · avg score ${s[k].avgScore?.toFixed(3) ?? 'n/a'}`);
console.log(`transitions ${JSON.stringify(s.transitions)}`);
console.log(`outcome transitions ${JSON.stringify(s.outcomeTransitions)} · unsupported lifecycle ${s.unsupportedLifecycle.rows} ${JSON.stringify(s.unsupportedLifecycle.byPolicy)} (legacy column: no lifecycle gate, #1542; gated rows count in outcome transitions, not per-mutant transitions)`);
if (s.pick) console.log(`pick legacy ${JSON.stringify(s.pick.legacy)}\npick current ${JSON.stringify(s.pick.current)}${s.pick.recorded ? `\npick recorded ${JSON.stringify(s.pick.recorded)}` : ''}`);
}
