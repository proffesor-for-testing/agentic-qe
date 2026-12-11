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
//
// #1536: both inputs pass the library preflight before anything executes. A
// repeated (policy, qualified sample) row — identical or conflicting — rejects
// the input: exit 2, a diagnostic naming the rows, and no pick.
import { readFileSync } from 'node:fs';
import { makeTestGenerationTask, FIXTURES } from './corpus/test-generation.mjs';
import { regradeCompletions, frozenCompletions, completionsFromArray, completionsFromReport, reportCostWarning, invalidCosts, RegradeInputError } from './lib/regrade.mjs';

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const asJson = argv.includes('--json');

const source = opt('--report') ?? opt('--completions') ?? 'built-in frozen set';

function loadCompletions() {
  const report = opt('--report');
  if (report) {
    const rec = JSON.parse(readFileSync(report, 'utf8'));
    const warning = reportCostWarning(rec); // stderr, so a --json stdout stays parseable
    if (warning) console.error(`⚠ ${warning}`);
    return completionsFromReport(rec);
  }
  const file = opt('--completions');
  if (file) return completionsFromArray(JSON.parse(readFileSync(file, 'utf8')));
  return frozenCompletions(FIXTURES);
}

const task = makeTestGenerationTask();
const samples = task.qualify(task.samples).filter((q) => q.qualified).map((q) => q.sample);
let result;
try {
  const completions = loadCompletions();
  // #1525: a negative, non-finite or non-numeric cost is unpriced, never cheap. stderr keeps --json stdout clean.
  for (const b of invalidCosts(completions)) console.error(`⚠ ${b.source}: ${b.field} ${JSON.stringify(b.value)} is not a finite number >= 0; read as unpriced (#1525)`);
  result = regradeCompletions({ samples, completions });
} catch (e) {
  if (!(e instanceof RegradeInputError)) throw e;
  if (asJson) console.log(JSON.stringify({ status: 'rejected', code: e.code, source, message: e.message, duplicates: e.duplicates, problems: e.problems }, null, 2));
  else console.error(`regrade · ${source} · ${e.message}`);
  // exitCode instead of process.exit(): exit() can cut off a piped stdout
  // (e.g. `--json | consumer`) at the 64 KB pipe buffer before it drains.
  process.exitCode = 2;
}

if (result && asJson) console.log(JSON.stringify(result, null, 2));
else if (result) printTable(result);

function printTable(result) {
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
if (s.pick) console.log(`pick legacy ${JSON.stringify(s.pick.legacy)}\npick current ${JSON.stringify(s.pick.current)}`);
}
