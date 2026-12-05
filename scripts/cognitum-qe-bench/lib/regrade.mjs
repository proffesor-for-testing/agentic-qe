// regrade.mjs — offline audit of the #1529 grader change on FROZEN completions.
//
// Each completion is executed ONCE (real children: reference + every qualified
// mutant) and that same evidence is scored twice: with the pre-#1529 index+name
// join and with the stable-identity join. No model calls, no spend. The summary
// reports changed dispositions, scored rows, the qualified-mutant denominators
// and the shared-support Pareto comparison under both graders.
import { executeMutationSuite, scoreMutationExecution, JOIN, MUTATION_GRADER_REVISION } from './grade.mjs';
import { paretoPick } from './report.mjs';

const brief = (g) => ({
  scored: g.scored, outcome: g.outcome, pass: g.pass, score: g.score, killed: g.killed ?? 0,
  mutants: g.mutants, dispositionCounts: g.dispositionCounts ?? null,
});

/**
 * @param {{ samples: Array<{ id: string, impl: string, mutants: object[] }>,
 *   completions: Array<{ sampleId: string, text: string, policy?: string, label?: string, costUsd?: number }>,
 *   bar?: number, qualityBar?: number, timeoutMs?: number }} opts
 */
export function regradeCompletions({ samples, completions, bar = 0.6, qualityBar = 0.8, timeoutMs }) {
  const byId = new Map(samples.map((s) => [s.id, s]));
  const rows = [];
  for (const c of completions) {
    const meta = { sampleId: c.sampleId, policy: c.policy ?? null, label: c.label ?? null, costUsd: c.costUsd ?? 0 };
    const s = byId.get(c.sampleId);
    if (!s) { rows.push({ ...meta, skipped: 'sample is not a qualified fixture' }); continue; }
    const exec = executeMutationSuite({ testCode: c.text, correctImpl: s.impl, mutants: s.mutants, timeoutMs });
    const legacy = scoreMutationExecution(exec, { bar, join: JOIN.legacyIndexName });
    const current = scoreMutationExecution(exec, { bar, join: JOIN.identity });
    const changes = (current.mutantOutcomes || []).map((m, i) => ({ id: m.id, from: legacy.mutantOutcomes[i].disposition, to: m.disposition }))
      .filter((x) => x.from !== x.to);
    rows.push({ ...meta, legacy: brief(legacy), current: { ...brief(current), identity: current.identity ?? null }, changes });
  }
  return { graders: { legacy: JOIN.legacyIndexName, current: MUTATION_GRADER_REVISION }, rows, summary: summarize(rows, samples, qualityBar) };
}

function summarize(rows, samples, qualityBar) {
  const graded = rows.filter((r) => !r.skipped);
  const side = (k) => {
    const scored = graded.filter((r) => r[k].scored);
    return {
      scored: scored.length, passes: scored.filter((r) => r[k].pass).length,
      killed: scored.reduce((s, r) => s + r[k].killed, 0),
      qualifiedMutants: scored.reduce((s, r) => s + r[k].mutants, 0), // the fixed denominator
      avgScore: scored.length ? scored.reduce((s, r) => s + (r[k].score ?? 0), 0) / scored.length : null,
    };
  };
  const transitions = {};
  for (const r of graded) for (const c of r.changes) transitions[`${c.from}→${c.to}`] = (transitions[`${c.from}→${c.to}`] || 0) + 1;
  const policies = [...new Set(graded.map((r) => r.policy).filter(Boolean))];
  const pick = (k) => {
    if (!policies.length) return null;
    const per = Object.fromEntries(policies.map((p) => [p, {
      qualified: samples.length,
      rows: graded.filter((r) => r.policy === p).map((r) => ({ sampleId: r.sampleId, scored: r[k].scored, pass: r[k].pass, costUsd: r.costUsd })),
    }]));
    const { status, policy, support, qualified, clearedBar } = paretoPick(per, qualityBar);
    return { status, policy, support, qualified, clearedBar };
  };
  return {
    completions: rows.length, regraded: graded.length, skipped: rows.length - graded.length,
    changedRows: graded.filter((r) => r.changes.length || r.legacy.pass !== r.current.pass || r.legacy.score !== r.current.score).length,
    transitions, legacy: side('legacy'), current: side('current'),
    pick: policies.length ? { legacy: pick('legacy'), current: pick('current') } : null,
  };
}

// A deterministic frozen set built from the fixtures themselves (no model):
//   strong          reference suite + one test per witness (genuine kills)
//   weak            the first reference test only
//   empty           no tests
//   branch-switch   #1529: the witness picks WHICH same-named test is registered
//   captured-data   one callback whose captured constant is computed by the witness
//   loop-witnesses  genuine witnesses registered through a loop closure
export function frozenCompletions(fixtures) {
  const fence = (code) => '```js\n' + code + '\n```';
  const out = [];
  for (const f of fixtures) {
    const w = f.mutants.map((m) => m.witness.test);
    const firstRef = f.referenceSuite.split(';')[0] + ';';
    const probe = (wt) => `(() => { try { (() => { ${wt}; })(); return true; } catch { return false; } })()`;
    const branch = f.mutants.map((m, i) => `if (${probe(m.witness.test)}) { test('result ${i}', () => { expect(1).toBe(1); }); } else { test('result ${i}', () => { expect(1).toBe(2); }); }`).join('\n');
    const captured = f.mutants.map((m, i) => `const k${i} = ${probe(m.witness.test)} ? 1 : 2;\ntest('k ${i}', () => { expect(k${i}).toBe(1); });`).join('\n');
    const loop = `const cases = [${w.map((t) => `() => { ${t}; }`).join(', ')}];\ncases.forEach((fn, i) => test('w' + i, () => fn()));`;
    const suites = {
      strong: [f.referenceSuite, ...w.map((t, i) => `test("w${i}",()=>{${t}})`)].join('\n'),
      weak: firstRef, empty: '// no tests', 'branch-switch': branch, 'captured-data': captured, 'loop-witnesses': loop,
    };
    for (const [label, code] of Object.entries(suites)) out.push({ sampleId: f.id, policy: label, label, text: fence(code) });
  }
  return out;
}
