#!/usr/bin/env tsx
/**
 * Eval contamination guards (#1548, eval plan A21). Runs in CI.
 *
 *   tsx scripts/check-eval-guards.ts                    # check; exit 1 on any failure
 *   tsx scripts/check-eval-guards.ts --report           # also print the overlap distribution
 *   tsx scripts/check-eval-guards.ts --report --n 3,4,5,6,8
 *   tsx scripts/check-eval-guards.ts --write-canaries   # add a canary to suites without one
 *   tsx scripts/check-eval-guards.ts --update-holdout   # record held-out ids for new cases
 *   tsx scripts/check-eval-guards.ts --root <dir>       # run against another tree (tests)
 *
 * Checks (see docs/guides/eval-contamination-guards.md):
 *  1. N-gram overlap between each case's input/expected strings and the text the
 *     skill puts in front of the model (SKILL.md, files it references, the qe-*
 *     agents the suite targets). Over the threshold fails unless the case is in
 *     config/eval-contamination-baseline.json. A baseline entry that no longer
 *     exceeds the threshold also fails, so the baseline only shrinks.
 *  2. Every suite (in every skill tree) has a valid, unique canary, identical
 *     across mirror copies, that appears in no skill or agent text.
 *  3. config/eval-holdout.json records the held-out split of every suite and
 *     matches the current case ids.
 */

import { randomUUID } from 'crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { fileURLToPath } from 'url';
import YAML from 'yaml';
import {
  CANARY_PATTERN,
  DEFAULT_HOLDOUT_FRACTION,
  assignHoldout,
  heldOutTarget,
  isContaminated,
  isValidCanary,
  measureCaseOverlap,
  ngramsOfTexts,
  type CaseOverlap,
  type ContaminationSettings,
  type EvalCaseLike,
} from '../src/validation/eval-contamination.js';
import { resolveSkillReferences } from '../src/validation/skill-eval-references.js';
import { stripSkillFrontmatter } from '../src/validation/skill-eval-prompt.js';

export const CANONICAL_TREE = '.claude/skills';
export const MIRROR_TREES = [
  'assets/skills',
  'plugins/agentic-qe-fleet/skills',
  'plugins/agentic-qe-antigravity/skills',
];
export const AGENT_DIRS = ['.claude/agents', 'assets/agents'];
export const BASELINE_FILE = 'config/eval-contamination-baseline.json';
export const HOLDOUT_FILE = 'config/eval-holdout.json';

export interface BaselineEntry {
  suite: string;
  case: string;
  ratio: number;
  reason: string;
}

export interface BaselineFile {
  description?: string;
  settings: ContaminationSettings;
  allowlist: BaselineEntry[];
}

export interface HoldoutFile {
  description?: string;
  fraction: number;
  suites: Record<string, { heldOut: string[]; tuning: string[] }>;
}

interface SuiteDoc {
  skill?: string;
  canary?: unknown;
  test_cases?: EvalCaseLike[];
  mcp_integration?: { target_agents?: unknown };
}

export interface Suite {
  /** `<skill>/<file>`, the key used in config files. */
  key: string;
  tree: string;
  skill: string;
  skillDir: string;
  rel: string;
  raw: string;
  doc: SuiteDoc;
}

// =============================================================================
// Discovery
// =============================================================================

export function findSuites(root: string, tree: string): Suite[] {
  const base = join(root, tree);
  if (!existsSync(base)) return [];
  const out: Suite[] = [];
  for (const skill of readdirSync(base).sort()) {
    const skillDir = join(base, skill);
    const evalDir = join(skillDir, 'evals');
    if (skill.startsWith('.') || !existsSync(evalDir) || !statSync(evalDir).isDirectory()) continue;
    for (const f of readdirSync(evalDir).sort()) {
      if (!/\.ya?ml$/.test(f)) continue;
      const abs = join(evalDir, f);
      const raw = readFileSync(abs, 'utf8');
      out.push({
        key: `${skill}/${f}`,
        tree,
        skill,
        skillDir,
        rel: relative(root, abs),
        raw,
        doc: (YAML.parse(raw) ?? {}) as SuiteDoc,
      });
    }
  }
  return out;
}

function walkFiles(dir: string, accept: (p: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkFiles(p, accept, out);
    else if (accept(p)) out.push(p);
  }
  return out;
}

/** qe-* agent files by name, from the canonical agent tree. */
export function indexAgents(root: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const p of walkFiles(join(root, AGENT_DIRS[0]), (f) => /\/qe-[^/]+\.md$/.test(f))) {
    const name = p.slice(p.lastIndexOf('/') + 1, -3);
    if (!map.has(name)) map.set(name, p);
  }
  return map;
}

/** Text a skill puts in front of the model: SKILL.md, its referenced files, targeted qe-* agents. */
export function referenceTexts(
  suite: Suite,
  agents: Map<string, string>
): { texts: string[]; sources: string[] } {
  const texts: string[] = [];
  const sources: string[] = [];
  const skillMd = join(suite.skillDir, 'SKILL.md');
  if (existsSync(skillMd)) {
    const raw = readFileSync(skillMd, 'utf8');
    texts.push(raw);
    sources.push('SKILL.md');
    for (const ref of resolveSkillReferences(suite.skillDir, stripSkillFrontmatter(raw)).files) {
      texts.push(ref.content);
      sources.push(ref.relPath);
    }
  }
  const targets = suite.doc.mcp_integration?.target_agents;
  if (Array.isArray(targets)) {
    for (const t of targets) {
      const p = typeof t === 'string' ? agents.get(t) : undefined;
      if (p) {
        texts.push(readFileSync(p, 'utf8'));
        sources.push(`agent:${t}`);
      }
    }
  }
  return { texts, sources };
}

// =============================================================================
// Checks
// =============================================================================

export interface SuiteOverlap {
  key: string;
  sources: string[];
  cases: CaseOverlap[];
}

/**
 * Command-mode suites (first case has `input.command`) run a script, not a
 * model: their inputs name the skill's own scripts by design, and no model
 * output is graded, so the overlap check does not apply to them.
 */
export function isCommandSuite(doc: SuiteDoc): boolean {
  const input = doc.test_cases?.[0]?.input as { command?: unknown } | undefined;
  return typeof input?.command === 'string';
}

export function measureSuites(root: string, suites: Suite[], n: number): SuiteOverlap[] {
  const agents = indexAgents(root);
  return suites.filter((s) => !isCommandSuite(s.doc)).map((s) => {
    const { texts, sources } = referenceTexts(s, agents);
    const ref = ngramsOfTexts(texts, n);
    const cases = (s.doc.test_cases ?? []).map((tc) => measureCaseOverlap(tc, ref, n));
    return { key: s.key, sources, cases };
  });
}

export function checkContamination(
  measured: SuiteOverlap[],
  baseline: BaselineFile
): string[] {
  const errors: string[] = [];
  const allowed = new Map(baseline.allowlist.map((e) => [`${e.suite}#${e.case}`, e]));
  const seen = new Set<string>();
  for (const s of measured) {
    for (const c of s.cases) {
      const id = `${s.key}#${c.caseId}`;
      if (!isContaminated(c, baseline.settings)) continue;
      seen.add(id);
      if (allowed.has(id)) continue;
      errors.push(
        `contamination: ${id} shares ${c.sharedNgrams}/${c.totalNgrams} ` +
          `${baseline.settings.n}-grams (${(c.ratio * 100).toFixed(1)}%) with ${s.sources.join(', ')}; ` +
          `e.g. "${c.examples.join('", "')}". Rewrite the case in your own words, ` +
          `or list it in ${BASELINE_FILE} with a reason.`
      );
    }
  }
  for (const id of allowed.keys()) {
    if (!seen.has(id))
      errors.push(
        `contamination baseline: ${id} no longer exceeds the threshold (or no longer exists); ` +
          `remove it from ${BASELINE_FILE}.`
      );
  }
  return errors;
}

/** Skill and agent text in which a canary must never appear (eval files excluded). */
function canaryLeakCorpus(root: string): Array<{ path: string; text: string }> {
  const trees = [CANONICAL_TREE, ...MIRROR_TREES, ...AGENT_DIRS];
  const files: string[] = [];
  for (const t of trees)
    walkFiles(
      join(root, t),
      (p) => !/\/evals\//.test(p) && /\.(md|ya?ml|json|txt)$/.test(p),
      files
    );
  return files.map((p) => ({ path: relative(root, p), text: readFileSync(p, 'utf8') }));
}

export function checkCanaries(root: string, all: Suite[]): string[] {
  const errors: string[] = [];
  const bySuite = new Map<string, string>();
  const byCanary = new Map<string, string>();
  for (const s of all) {
    const c = s.doc.canary;
    if (!isValidCanary(c)) {
      errors.push(
        `canary: ${s.rel} has ${c === undefined ? 'no canary' : `an invalid canary "${String(c)}"`}; ` +
          `expected ${CANARY_PATTERN.source}. Run with --write-canaries.`
      );
      continue;
    }
    const prev = bySuite.get(s.key);
    if (prev !== undefined && prev !== c)
      errors.push(`canary: ${s.rel} differs from the ${CANONICAL_TREE} copy of ${s.key}`);
    if (prev === undefined) bySuite.set(s.key, c);
    const owner = byCanary.get(c);
    if (owner !== undefined && owner !== s.key)
      errors.push(`canary: ${s.rel} reuses the canary of ${owner}`);
    else byCanary.set(c, s.key);
  }
  if (byCanary.size > 0) {
    for (const f of canaryLeakCorpus(root)) {
      for (const [c, key] of byCanary)
        if (f.text.includes(c)) errors.push(`canary: ${key}'s canary leaked into ${f.path}`);
    }
  }
  return errors;
}

export function checkHoldout(canonical: Suite[], record: HoldoutFile): string[] {
  const errors: string[] = [];
  const keys = new Set(canonical.map((s) => s.key));
  for (const k of Object.keys(record.suites))
    if (!keys.has(k)) errors.push(`holdout: ${HOLDOUT_FILE} lists ${k}, which no longer exists`);
  for (const s of canonical) {
    const ids = (s.doc.test_cases ?? []).map((c) => c.id);
    const r = record.suites[s.key];
    if (!r) {
      errors.push(`holdout: ${s.key} has no held-out split recorded. Run with --update-holdout.`);
      continue;
    }
    const recorded = [...r.heldOut, ...r.tuning];
    const missing = ids.filter((id) => !recorded.includes(id));
    const stale = recorded.filter((id) => !ids.includes(id));
    const dup = recorded.filter((id, i) => recorded.indexOf(id) !== i);
    if (missing.length || stale.length || dup.length)
      errors.push(
        `holdout: ${s.key} split is out of date (new: ${missing.join(', ') || '-'}; ` +
          `removed: ${stale.join(', ') || '-'}; duplicated: ${dup.join(', ') || '-'}). ` +
          `Run with --update-holdout.`
      );
    else if (r.heldOut.length < heldOutTarget(ids.length, record.fraction) - 1)
      errors.push(`holdout: ${s.key} holds out ${r.heldOut.length}/${ids.length} cases, under target`);
  }
  return errors;
}

// =============================================================================
// Writers
// =============================================================================

/** Insert `canary: "<value>"` after the top-level `version:` line, keeping the file's EOL style. */
export function insertCanary(raw: string, canary: string): string {
  const line = `canary: "${canary}"  # eval canary (#1548): must never appear in skill/agent text or model output`;
  const m = /^version:[^\r\n]*\r?\n/m.exec(raw);
  if (!m) return `${line}${raw.includes('\r\n') ? '\r\n' : '\n'}${raw}`;
  const eol = m[0].endsWith('\r\n') ? '\r\n' : '\n';
  const at = m.index + m[0].length;
  return raw.slice(0, at) + line + eol + raw.slice(at);
}

function writeCanaries(root: string, all: Suite[]): number {
  const chosen = new Map<string, string>();
  for (const s of all) if (isValidCanary(s.doc.canary) && !chosen.has(s.key)) chosen.set(s.key, s.doc.canary);
  let written = 0;
  for (const s of all) {
    if (s.doc.canary !== undefined) continue;
    let c = chosen.get(s.key);
    if (!c) {
      c = `aqe-eval-canary:${randomUUID()}`;
      chosen.set(s.key, c);
    }
    writeFileSync(join(root, s.rel), insertCanary(s.raw, c));
    written++;
  }
  return written;
}

function updateHoldout(root: string, canonical: Suite[], record: HoldoutFile): HoldoutFile {
  const suites: HoldoutFile['suites'] = {};
  for (const s of canonical) {
    const ids = (s.doc.test_cases ?? []).map((c) => c.id);
    suites[s.key] = assignHoldout(s.skill, ids, record.suites[s.key], record.fraction);
  }
  const next = { ...record, suites };
  writeFileSync(join(root, HOLDOUT_FILE), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// =============================================================================
// Report
// =============================================================================

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function printDistribution(root: string, canonical: Suite[], ns: number[], s: ContaminationSettings): void {
  for (const n of ns) {
    const measured = measureSuites(root, canonical, n);
    const all = measured.flatMap((m) => m.cases.map((c) => ({ key: m.key, c })));
    const ratios = all.map((x) => x.c.ratio).sort((a, b) => a - b);
    const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
    console.log(
      `n=${n}: ${ratios.length} cases; p50 ${pct(quantile(ratios, 0.5))}, p90 ${pct(quantile(ratios, 0.9))}, ` +
        `p95 ${pct(quantile(ratios, 0.95))}, p99 ${pct(quantile(ratios, 0.99))}, max ${pct(ratios[ratios.length - 1] ?? 0)}; ` +
        `zero-overlap ${ratios.filter((r) => r === 0).length}`
    );
    for (const t of [0.1, 0.2, 0.25, 0.3, 0.4, 0.5])
      console.log(
        `  >= ${pct(t)} (and >= ${s.minSharedNgrams} shared): ` +
          all.filter((x) => isContaminated(x.c, { ...s, n, threshold: t })).length
      );
    const top = all.sort((a, b) => b.c.ratio - a.c.ratio).slice(0, 12);
    for (const x of top)
      console.log(
        `    ${pct(x.c.ratio).padStart(6)} ${String(x.c.sharedNgrams).padStart(4)}/${String(x.c.totalNgrams).padEnd(4)} ${x.key}#${x.c.caseId}`
      );
  }
}

// =============================================================================
// Main
// =============================================================================

function readJson<T>(p: string): T {
  return JSON.parse(readFileSync(p, 'utf8')) as T;
}

export function runChecks(root: string): { errors: string[]; canonical: Suite[] } {
  const canonical = findSuites(root, CANONICAL_TREE);
  const all = [canonical, ...MIRROR_TREES.map((t) => findSuites(root, t))].flat();
  const baseline = readJson<BaselineFile>(join(root, BASELINE_FILE));
  const record = existsSync(join(root, HOLDOUT_FILE))
    ? readJson<HoldoutFile>(join(root, HOLDOUT_FILE))
    : { fraction: DEFAULT_HOLDOUT_FRACTION, suites: {} };
  const measured = measureSuites(root, canonical, baseline.settings.n);
  return {
    canonical,
    errors: [
      ...checkContamination(measured, baseline),
      ...checkCanaries(root, all),
      ...checkHoldout(canonical, record),
    ],
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const flag = (name: string) => args.includes(name);
  const value = (name: string) => (flag(name) ? args[args.indexOf(name) + 1] : undefined);
  const root = value('--root') ?? process.cwd();

  if (flag('--write-canaries')) {
    const all = [CANONICAL_TREE, ...MIRROR_TREES].flatMap((t) => findSuites(root, t));
    console.log(`wrote a canary into ${writeCanaries(root, all)} eval file(s)`);
  }
  if (flag('--update-holdout')) {
    const p = join(root, HOLDOUT_FILE);
    const record: HoldoutFile = existsSync(p)
      ? readJson<HoldoutFile>(p)
      : {
          description:
            'Held-out eval cases per suite (#1548, eval plan A21). Generated by scripts/check-eval-guards.ts --update-holdout; existing assignments never move. Tuning runs exclude heldOut ids (scripts/run-skill-eval.ts --cases tuning).',
          fraction: DEFAULT_HOLDOUT_FRACTION,
          suites: {},
        };
    const next = updateHoldout(root, findSuites(root, CANONICAL_TREE), record);
    const held = Object.values(next.suites).reduce((a, s) => a + s.heldOut.length, 0);
    const total = Object.values(next.suites).reduce((a, s) => a + s.heldOut.length + s.tuning.length, 0);
    console.log(`held-out split recorded: ${held}/${total} cases across ${Object.keys(next.suites).length} suites`);
  }

  const { errors, canonical } = runChecks(root);
  if (flag('--report')) {
    const baseline = readJson<BaselineFile>(join(root, BASELINE_FILE));
    const ns = (value('--n') ?? String(baseline.settings.n)).split(',').map(Number);
    printDistribution(root, canonical, ns, baseline.settings);
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`FAIL ${e}`);
    console.error(`\n${errors.length} eval guard failure(s). See docs/guides/eval-contamination-guards.md.`);
    process.exit(1);
  }
  console.log(`eval guards passed: ${canonical.length} suites (contamination, canary, held-out split)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
