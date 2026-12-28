#!/usr/bin/env node
// =============================================================================
// Dependency Update (ADR-115) — controlled, in-range lockfile refresh.
//
// Why a custom updater instead of Dependabot/Renovate:
//   This repo declares 15 optionalDependencies — the @ruvector/* native
//   binaries (per-platform), hnswlib-node, rvlite. Dependabot regenerates the
//   lockfile on the runner's single platform and PRUNES the optional entries
//   for every OTHER platform. The pruned lock then fails `npm ci` with EUSAGE
//   on those platforms (this broke a real install). So the off-the-shelf bot is
//   actively wrong for us. (See: dependabot-lockfile-drops-optional-deps note.)
//
// Two modes (both in-range only — never --force, never a major bump):
//   (default)  Security-targeted: `npm audit fix --package-lock-only`. Touches
//              ONLY packages with a known advisory, applying the in-range fix
//              (the @grpc/grpc-js 1.14.3 -> 1.14.4 case). Small, reviewable,
//              security-relevant diffs — safe to automate into a PR.
//   --all      Lockfile maintenance: `npm update --package-lock-only`. Refreshes
//              every dependency to its newest in-range version. Much broader
//              churn (loose-range transitives can still cross majors), so this
//              is opt-in for a human-reviewed periodic sweep, not the bot.
//
// What this does (#1403: fail closed, classify every transition):
//   1. Snapshot the pre-update lockfile bytes, the optional platform entries and
//      an in-repo audit. An unreadable lockfile or audit rejects the run.
//   2. Run the chosen update command (in-range only) and record its exit status,
//      signal, stdout/stderr tails and whether npm reported an error.
//      `npm audit fix` also exits 1 when it applied every in-range fix but
//      advisories remain (e.g. a transitive exact pin). That exit counts as
//      success only with evidence (see residualAdvisoriesOnly); the remaining
//      advisories are listed in the report and as a workflow warning.
//   3. Compare the UNION of lock paths before/after and classify each change as
//      UPGRADE, DOWNGRADE, ADDED, REMOVED or REPLACED (semver comparison via the
//      `semver` package; aliases, git/file/tarball sources and integrity-only
//      changes are REPLACED, never ordered).
//   3b. Prove "in-range" instead of assuming it (PR #1732: a root override
//      `"hono": ">=4.13.5"` let `npm audit fix` move hono 4.13.16 -> 5.0.6
//      although its only dependents declare ^4). Every changed version is
//      checked against the ranges declared by the lock packages that resolve
//      to it and by package.json, for semver-major / 0.x-minor crossings, and
//      for engines.node changes (scripts/dependency-range-check.mjs).
//   4. Decide a disposition:
//        REJECTED         command failed or was signalled, a lockfile or audit
//                         could not be read, an optional platform dep was
//                         pruned, a changed version violates a declared range,
//                         or (security mode) a version crosses a major. The
//                         pre-update lock bytes are restored and no PR is
//                         opened: npm already picked the version, so no
//                         in-range alternative can be produced without a
//                         human changing the override or range.
//        NO_CHANGE        command succeeded and the lockfile did not move.
//        REVIEW_REQUIRED  any DOWNGRADE, REMOVED or REPLACED transition, the
//                         lockfile moved without a version transition, a range
//                         could not be checked, an engines.node change excludes
//                         a CI Node version, or (--all) a major crossing.
//        ADMITTED         only UPGRADE and ADDED transitions, all in range.
//
// Writes reports/dependency-update.{json,md} for every disposition, and
// `disposition=<X>` to $GITHUB_OUTPUT when set. Exits 1 on REJECTED, else 0.
// =============================================================================

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import semver from 'semver';
import { runRepoAudit } from './dependency-audit.mjs';
import { checkRanges, inRangeStatement, rangeFindings, renderRangeSections, workflowNodeVersions } from './dependency-range-check.mjs';

const ROOT = resolve(process.cwd());
const LOCK = join(ROOT, 'package-lock.json');
const STDERR_TAIL = 2000;
const STDOUT_TAIL = 4000;
// npm prints every real failure (network, ERESOLVE, audit endpoint) as `npm error`
// (npm >= 10) or `npm ERR!` (older) lines on stderr.
const NPM_ERROR_LINE = /^npm (?:error|ERR!)/m;
const REVIEW_KINDS = ['DOWNGRADE', 'REMOVED', 'REPLACED'];
const KINDS = ['UPGRADE', 'DOWNGRADE', 'ADDED', 'REMOVED', 'REPLACED'];

function run(cmd, args) {
  try {
    const stdout = execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return { stdout, status: 0, signal: null, stderr: '' };
  } catch (e) {
    return {
      stdout: (e.stdout ?? '').toString(),
      status: typeof e.status === 'number' ? e.status : null,
      signal: e.signal ?? null,
      stderr: (e.stderr ?? '').toString() || String(e.message ?? ''),
    };
  }
}

/** Parse a lockfile; throws a descriptive error instead of yielding an empty map. */
export function parseLock(lockText, label = 'lockfile') {
  let lock;
  try { lock = JSON.parse(lockText); } catch (e) { throw new Error(`${label} is not valid JSON: ${e.message}`); }
  if (!lock || typeof lock.packages !== 'object' || lock.packages === null) {
    throw new Error(`${label} has no "packages" map (lockfileVersion 2+ required)`);
  }
  return lock;
}

/** Map of `node_modules/...` path -> resolved version, from a lockfile string. */
export function lockVersions(lockText) {
  const out = new Map();
  for (const [path, node] of Object.entries(parseLock(lockText).packages)) {
    if (path && node?.version) out.set(path, node.version);
  }
  return out;
}

/** Which guard-set packages have a lockfile entry (any node_modules/... path). */
export function presentOptionals(versions, guard) {
  const present = new Set();
  for (const path of versions.keys()) {
    for (const name of guard) {
      if (path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`)) present.add(name);
    }
  }
  return present;
}

const pathName = (path) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);

function sourceType(node) {
  if (node.link) return 'link';
  const r = node.resolved ?? '';
  if (!r) return 'none';
  if (/^git(\+[a-z]+)?:/.test(r) || r.startsWith('github:')) return 'git';
  if (r.startsWith('file:')) return 'file';
  if (/^https?:\/\/.*\/-\/[^/]+\.tgz$/.test(r)) return 'registry';
  return 'tarball';
}

function scopeOf(node) {
  if (node.devOptional || (node.dev && node.optional)) return 'dev-optional';
  if (node.dev) return 'dev';
  if (node.optional) return 'optional';
  return 'prod';
}

function directNames(lock) {
  const root = lock.packages[''] ?? {};
  return new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
    .flatMap((k) => Object.keys(root[k] ?? {})));
}

/** Package names (from either lock) that declare a dependency on `name`, for "why is it here". */
function requiredBy(name, locks) {
  const out = new Set();
  for (const lock of locks) {
    for (const [path, node] of Object.entries(lock.packages)) {
      if (!path) continue;
      const deps = { ...node.dependencies, ...node.optionalDependencies, ...node.peerDependencies };
      if (Object.prototype.hasOwnProperty.call(deps, name)) out.add(node.name ?? pathName(path));
    }
  }
  return [...out].sort().slice(0, 5);
}

function compareEntries(a, b) {
  const nameA = a.name ?? null;
  const nameB = b.name ?? null;
  if (nameA !== nameB) return { kind: 'REPLACED', detail: `package changed (${nameA ?? 'path name'} -> ${nameB ?? 'path name'})` };
  const srcA = sourceType(a);
  const srcB = sourceType(b);
  if (srcA !== srcB) return { kind: 'REPLACED', detail: `source changed (${srcA} -> ${srcB})` };
  const va = semver.valid(a.version ?? '');
  const vb = semver.valid(b.version ?? '');
  if (va && vb && srcA === 'registry') {
    const cmp = semver.compare(vb, va);
    if (cmp > 0) return { kind: 'UPGRADE', detail: '' };
    if (cmp < 0) return { kind: 'DOWNGRADE', detail: '' };
    return { kind: 'REPLACED', detail: 'same version, different resolved/integrity' };
  }
  return { kind: 'REPLACED', detail: `non-semver or non-registry version (${srcA})` };
}

const identity = (n) => JSON.stringify([n.name ?? null, n.version ?? null, n.resolved ?? null, n.integrity ?? null, !!n.link]);

/**
 * Every lock path that changed identity between the two lockfiles, classified.
 * Throws when either lockfile cannot be parsed.
 */
export function classifyTransitions(beforeText, afterText) {
  const before = parseLock(beforeText, 'pre-update lockfile');
  const after = parseLock(afterText, 'post-update lockfile');
  const direct = new Set([...directNames(before), ...directNames(after)]);
  const paths = new Set([...Object.keys(before.packages), ...Object.keys(after.packages)]);
  paths.delete('');
  const out = [];
  for (const path of [...paths].sort()) {
    const a = before.packages[path];
    const b = after.packages[path];
    if (a && b && identity(a) === identity(b)) continue;
    const node = b ?? a;
    const name = node.name ?? pathName(path);
    const { kind, detail } = !a ? { kind: 'ADDED', detail: '' } : !b ? { kind: 'REMOVED', detail: '' } : compareEntries(a, b);
    out.push({
      path,
      name,
      kind,
      from: a?.version ?? null,
      to: b?.version ?? null,
      fromSource: a ? sourceType(a) : null,
      toSource: b ? sourceType(b) : null,
      detail,
      scope: scopeOf(node),
      direct: path === `node_modules/${pathName(path)}` && direct.has(pathName(path)),
      requiredBy: requiredBy(name, [before, after]),
    });
  }
  return out;
}

/** An audit is usable only if npm's output parsed and carried vulnerability totals. */
export function auditUsable(audit) {
  return audit?.ok === true && Number.isFinite(audit?.totals?.total);
}

export function countKinds(transitions) {
  const counts = Object.fromEntries(KINDS.map((k) => [k, 0]));
  for (const t of transitions) counts[t.kind] += 1;
  return counts;
}

/**
 * True when a non-zero `npm audit fix` exit only means "advisories remain".
 * npm exits 1 after applying every in-range fix if any advisory is left. Treating that as a
 * failed command lets one unfixable advisory block every fixable one. Accepted
 * only with all of: security mode, exit 1 without a signal, no `npm error`
 * line, and a readable post-update audit that still lists advisories. Pure.
 */
export function residualAdvisoriesOnly({ mode, command, auditAfter }) {
  return mode === 'security'
    && !command?.signal
    && command?.status === 1
    && command?.npmErrorReported === false
    && auditUsable(auditAfter)
    && auditAfter.totals.total > 0;
}

/** Overall verdict for a run. Pure; `errors` carries parse failures from main(). */
export function decideDisposition({ mode, command, lockChanged, transitions, auditBefore, auditAfter, droppedOptionals, errors = [] }) {
  const reasons = [];
  if (command?.signal) reasons.push(`update command was terminated by ${command.signal}`);
  else if (command?.status !== 0 && !residualAdvisoriesOnly({ mode, command, auditAfter })) {
    reasons.push(`update command exited with status ${command?.status ?? 'unknown'}`);
  }
  reasons.push(...errors);
  // `undefined` = not attempted (an earlier step already failed); anything else must be usable.
  if (auditBefore !== undefined && !auditUsable(auditBefore)) reasons.push('pre-update npm audit output could not be read');
  if (auditAfter !== undefined && !auditUsable(auditAfter)) reasons.push('post-update npm audit output could not be read');
  if (droppedOptionals?.length) reasons.push(`optional platform deps pruned: ${droppedOptionals.join(', ')}`);
  const range = lockChanged ? rangeFindings(transitions, mode) : { reject: [], review: [] };
  reasons.push(...range.reject);
  if (reasons.length) return { disposition: 'REJECTED', reasons };

  if (!lockChanged) return { disposition: 'NO_CHANGE', reasons: [] };
  const counts = countKinds(transitions);
  const review = REVIEW_KINDS.filter((k) => counts[k] > 0).map((k) => `${counts[k]} ${k}`);
  const reviewReasons = [...(review.length ? [`lockfile has ${review.join(', ')}`] : []), ...range.review];
  if (reviewReasons.length) return { disposition: 'REVIEW_REQUIRED', reasons: reviewReasons };
  if (transitions.length === 0) return { disposition: 'REVIEW_REQUIRED', reasons: ['lockfile changed without any version transition'] };
  return { disposition: 'ADMITTED', reasons: [] };
}

/**
 * One Markdown table cell. Backslashes are escaped before pipes (so `\|` cannot
 * turn into an unescaped pipe), and line breaks become spaces so a value can
 * never split its row.
 */
export function cell(v) {
  if (v === null || v === undefined || v === '') return '—';
  return String(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, ' ');
}
const codeCell = (v) => (v === null || v === undefined || v === '' ? '—' : `\`${cell(v)}\``);

/** Markdown report (also the PR body). Rendered from the same object as the JSON report. */
export function renderMarkdown(report) {
  const { mode, disposition, reasons, command, transitions, counts, audit, optionalDeps } = report;
  const md = [];
  md.push(`# Automated in-range dependency update (${mode})`);
  md.push('');
  if (disposition === 'REVIEW_REQUIRED') {
    md.push(`> **REVIEW REQUIRED** — a human must confirm this update before merging: ${reasons.join('; ')}. ` +
      'A downgrade, removal, replacement or engines change can be legitimate resolver output.');
  } else if (disposition === 'REJECTED') {
    md.push(`> **REJECTED** — nothing is proposed: ${reasons.join('; ')}.`);
  }
  md.push('');
  md.push(`Disposition: **${disposition}** · Command: \`${command.argv.join(' ')}\` → ` +
    (command.signal ? `signal ${command.signal}` : `exit ${command.status ?? 'unknown'}`));
  md.push('');
  md.push(`Transitions: ${KINDS.map((k) => `${k} ${counts[k]}`).join(' · ')}`);
  const fmt = (a) => (a.usable ? `high ${a.high}, critical ${a.critical}, moderate ${a.moderate}` : 'unavailable');
  md.push(`Audit (in-repo): before ${fmt(audit.before)} → after ${fmt(audit.after)}`);
  md.push(`Optional platform deps: ${optionalDeps.tracked} tracked, ` +
    (optionalDeps.dropped.length ? `**dropped: ${optionalDeps.dropped.join(', ')}**` : '0 dropped'));

  const remaining = audit.remaining ?? [];
  if (remaining.length && disposition !== 'REJECTED') {
    md.push('');
    md.push('## Advisories this update could not fix');
    md.push('');
    md.push('`npm audit fix` applied every in-range fix it could; these advisories remain and need a manual ' +
      'change (for example a dependency or override that pins the vulnerable version).');
    md.push('');
    md.push('| Package | Severity | Vulnerable range | npm fixAvailable |');
    md.push('|---|---|---|---|');
    for (const f of remaining) md.push(`| ${codeCell(f.name)} | ${cell(f.severity)} | ${cell(f.range)} | ${cell(f.fixAvailable)} |`);
  }

  const review = transitions.filter((t) => REVIEW_KINDS.includes(t.kind));
  if (review.length) {
    md.push('');
    md.push('## Review required');
    md.push('');
    md.push('| Kind | Package | From | To | Scope | Required by | Detail |');
    md.push('|---|---|---|---|---|---|---|');
    for (const t of review) {
      md.push(`| ${t.kind} | ${codeCell(t.name)} | ${cell(t.from)} | ${cell(t.to)} | ${t.scope} | ${cell(t.requiredBy.join(', '))} | ${cell(t.detail)} |`);
    }
  }
  if (transitions.length) {
    md.push('');
    md.push('## All transitions');
    md.push('');
    md.push('| Kind | Package | Lock path | From | To | Scope | Direct |');
    md.push('|---|---|---|---|---|---|---|');
    for (const t of transitions) {
      md.push(`| ${t.kind} | ${codeCell(t.name)} | ${codeCell(t.path)} | ${cell(t.from)} | ${cell(t.to)} | ${t.scope} | ${t.direct ? 'yes' : 'no'} |`);
    }
  }
  md.push(...renderRangeSections(transitions, cell, codeCell));
  md.push('');
  md.push(`> ${inRangeStatement(report.rangeCheck)}`);
  md.push('>');
  md.push('> Generated by `scripts/dependency-update.mjs` per ADR-115. Which advisory a transition fixes is not inferred.');
  // #1344: this report is the PR body, so it carries the section that
  // scripts/check-pr-body.cjs requires (issue #401).
  md.push('');
  md.push('## Failure modes');
  md.push('');
  md.push('- A bumped package changes behaviour within its semver range: covered by the PR\'s CI test run.');
  md.push('- An optional platform dependency is pruned from the lockfile: the updater rejects the run (ADR-115 guard, tests/unit/scripts/dependency-update.test.ts).');
  md.push('- The update command or npm audit fails: the updater rejects the run and proposes nothing (#1403, same test file).');
  md.push('- `npm audit fix` exits 1 only because advisories remain: the fixes are proposed and the remaining advisories are listed above (same test file).');
  md.push('- A downgrade, removal or replacement is proposed: the run is REVIEW_REQUIRED and listed above (#1403, same test file).');
  md.push('- A changed version violates a range its dependents or package.json declare, or crosses a major version: the updater rejects the run (#1732 follow-up, tests/unit/scripts/dependency-range-check.test.ts).');
  md.push('- A changed engines.node excludes a Node version CI uses: the run is REVIEW_REQUIRED and listed above (same test file).');
  md.push('');
  md.push('### Required check (issue #401)');
  md.push('');
  md.push('- [x] **Every failure mode mentioned in this PR description has either (a) a test that exercises it, or (b) a linked tracking issue.**');
  return md.join('\n') + '\n';
}

function summariseAudit(a) {
  const t = a?.totals ?? {};
  return { usable: auditUsable(a), critical: t.critical ?? null, high: t.high ?? null, moderate: t.moderate ?? null, low: t.low ?? null };
}

/** Node specs the repo's GitHub workflows run on (empty when there is no .github/workflows). */
function ciNodeVersions() {
  const dir = join(ROOT, '.github', 'workflows');
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  return workflowNodeVersions(files.map((f) => readFileSync(join(dir, f), 'utf8')));
}

const sha256 = (text) => (text === null ? null : createHash('sha256').update(text).digest('hex'));

function main() {
  const all = process.argv.includes('--all');
  const mode = all ? 'maintenance' : 'security';
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const guard = new Set(Object.keys(pkg.optionalDependencies ?? {}));
  const argv = ['npm', ...(all ? ['update', '--package-lock-only'] : ['audit', 'fix', '--package-lock-only'])];
  const errors = [];

  const beforeText = readFileSync(LOCK, 'utf8');
  let beforeOptionals = new Set();
  try { beforeOptionals = presentOptionals(lockVersions(beforeText), guard); }
  catch (e) { errors.push(e.message.replace(/^lockfile/, 'pre-update lockfile')); }

  const auditBefore = errors.length ? undefined : runRepoAudit(ROOT);
  let command = { argv, status: null, signal: null, stderrTail: '', stdoutTail: '', npmErrorReported: null, skipped: true };
  let afterText = beforeText;
  let auditAfter;
  let transitions = [];
  let dropped = [];
  let rangeCheck = null;

  // Only run the update when the starting point is readable.
  if (!errors.length && auditUsable(auditBefore)) {
    console.log(`[deps:update] mode=${mode} — running \`${argv.join(' ')}\`...`);
    const upd = run(argv[0], argv.slice(1));
    command = {
      argv, status: upd.status, signal: upd.signal,
      stderrTail: upd.stderr.slice(-STDERR_TAIL), stdoutTail: upd.stdout.slice(-STDOUT_TAIL),
      npmErrorReported: NPM_ERROR_LINE.test(upd.stderr), skipped: false,
    };
    try { afterText = readFileSync(LOCK, 'utf8'); } catch (e) { afterText = null; errors.push(`post-update lockfile unreadable: ${e.message}`); }
    if (afterText !== null) {
      try {
        transitions = classifyTransitions(beforeText, afterText);
        const checked = checkRanges(parseLock(beforeText), parseLock(afterText), transitions, { rootPkg: pkg, ciNodeVersions: ciNodeVersions() });
        transitions = checked.transitions;
        rangeCheck = checked.summary;
        const afterOptionals = presentOptionals(lockVersions(afterText), guard);
        dropped = [...beforeOptionals].filter((n) => !afterOptionals.has(n));
      } catch (e) { errors.push(e.message); }
    }
    auditAfter = runRepoAudit(ROOT);
  }

  const lockChanged = afterText !== beforeText;
  const { disposition, reasons } = decideDisposition({
    mode,
    command: command.skipped ? { status: 0, signal: null } : command,
    lockChanged, transitions, auditBefore, auditAfter, droppedOptionals: dropped, errors,
  });

  if (disposition === 'REJECTED' && afterText !== beforeText) {
    writeFileSync(LOCK, beforeText); // restore the captured bytes, not a broad git checkout
  }

  const npmVersion = run('npm', ['--version']);
  const report = {
    schema: 'aqe.dependency-update@1',
    generatedAt: new Date().toISOString(),
    mode,
    disposition,
    reasons,
    command,
    nodeVersion: process.version,
    npmVersion: npmVersion.status === 0 ? npmVersion.stdout.trim() : null,
    lock: { beforeSha256: sha256(beforeText), afterSha256: sha256(afterText), changed: lockChanged, restored: disposition === 'REJECTED' && lockChanged },
    transitions,
    counts: countKinds(transitions),
    rangeCheck,
    audit: {
      before: summariseAudit(auditBefore),
      after: summariseAudit(auditAfter),
      remaining: auditUsable(auditAfter)
        ? auditAfter.findings.map(({ name, severity, range, fixAvailable }) => ({ name, severity, range, fixAvailable }))
        : [],
    },
    optionalDeps: { tracked: guard.size, before: [...beforeOptionals].sort(), dropped },
  };
  mkdirSync(join(ROOT, 'reports'), { recursive: true });
  writeFileSync(join(ROOT, 'reports', 'dependency-update.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(ROOT, 'reports', 'dependency-update.md'), renderMarkdown(report));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `disposition=${disposition}\n`);

  const summary = KINDS.map((k) => `${k.toLowerCase()} ${report.counts[k]}`).join(', ');
  if (disposition === 'REJECTED') {
    console.error(`[deps:update] REJECTED: ${reasons.join('; ')}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=Dependency update rejected::${reasons.join('; ')}`);
    if (command.stdoutTail) console.error(`[deps:update] npm stdout (tail):\n${command.stdoutTail}`);
    if (command.stderrTail) console.error(`[deps:update] npm stderr (tail):\n${command.stderrTail}`);
    if (report.lock.restored) console.error('[deps:update] restored the pre-update package-lock.json bytes.');
    process.exit(1);
  }
  console.log(`[deps:update] ${disposition}${reasons.length ? ` (${reasons.join('; ')})` : ''}; ${summary}.`);
  const remaining = report.audit.remaining;
  if (remaining.length) {
    const list = remaining.map((f) => `${f.name} (${f.severity})`).join(', ');
    console.log(`[deps:update] ${remaining.length} advisories remain that no in-range update fixes: ${list}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Advisories without an in-range fix::${list}`);
  }
}

// Run as CLI; stay importable (without shelling out to npm) for unit tests.
if (import.meta.url === `file://${process.argv[1]}`) main();
