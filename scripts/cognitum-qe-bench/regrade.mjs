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
import { readFileSync } from 'node:fs';
import { makeTestGenerationTask, FIXTURES } from './corpus/test-generation.mjs';
import { regradeCompletions, frozenCompletions } from './lib/regrade.mjs';

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };

function loadCompletions() {
  const report = opt('--report');
  if (report) {
    const r = JSON.parse(readFileSync(report, 'utf8'));
    const task = (r.perTask || []).find((t) => t.task === 'test-generation');
    if (!task) throw new Error('report has no test-generation task');
    const out = [];
    for (const [policy, a] of Object.entries(task.perPolicy || {})) {
      for (const row of a.rows || []) if (typeof row.completion === 'string') out.push({ sampleId: row.sampleId, policy, label: policy, text: row.completion, costUsd: row.costUsd || 0 });
    }
    if (!out.length) throw new Error('report rows carry no completion text (run the bench with --keep-completions)');
    return { source: report, completions: out };
  }
  const file = opt('--completions');
  if (file) return { source: file, completions: JSON.parse(readFileSync(file, 'utf8')) };
  return { source: 'built-in frozen set', completions: frozenCompletions(FIXTURES) };
}

const task = makeTestGenerationTask();
const samples = task.qualify(task.samples).filter((q) => q.qualified).map((q) => q.sample);
const { source, completions } = loadCompletions();
const result = regradeCompletions({ samples, completions });

if (argv.includes('--json')) { console.log(JSON.stringify(result, null, 2)); process.exit(0); }
const d = (g) => `${g.score == null ? 'n/a' : g.score.toFixed(2)}/${g.pass ?? '-'} ${g.scored ? '' : '(unscored) '}${g.outcome}`;
console.log(`regrade · ${source} · ${result.graders.legacy} vs ${result.graders.current}`);
console.log('fixture      completion      legacy(score/pass)        current(score/pass)       changed dispositions');
for (const r of result.rows) {
  if (r.skipped) { console.log(`${r.sampleId.padEnd(12)} ${String(r.label).padEnd(15)} skipped: ${r.skipped}`); continue; }
  const ch = r.changes.map((c) => `${c.id}:${c.from}→${c.to}`).join(' ');
  console.log(`${r.sampleId.padEnd(12)} ${String(r.label).padEnd(15)} ${d(r.legacy).padEnd(25)} ${d(r.current).padEnd(25)} ${ch}`);
}
const s = result.summary;
console.log(`\nrows ${s.regraded}/${s.completions} regraded · ${s.changedRows} changed`);
for (const k of ['legacy', 'current']) console.log(`${k.padEnd(8)} scored ${s[k].scored} · passes ${s[k].passes} · killed ${s[k].killed}/${s[k].qualifiedMutants} qualified mutants · avg score ${s[k].avgScore?.toFixed(3) ?? 'n/a'}`);
console.log(`transitions ${JSON.stringify(s.transitions)}`);
if (s.pick) console.log(`pick legacy ${JSON.stringify(s.pick.legacy)}\npick current ${JSON.stringify(s.pick.current)}`);
