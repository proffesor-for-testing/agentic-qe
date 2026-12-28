// =============================================================================
// Dependency range check (ADR-115) — proves the "in-range only" claim.
//
// `npm audit fix` and `npm update` without --force are NOT guaranteed to stay
// inside the ranges dependents declare: a root `overrides` entry such as
// `"hono": ">=4.13.5"` replaces every dependent's range, so npm resolved
// hono 4.13.16 -> 5.0.6 even though @modelcontextprotocol/sdk declares
// `hono: ^4.11.4` (PR #1732). This module checks every changed lock entry
// against the ranges declared by the lock packages that resolve to it (Node
// resolution: nearest node_modules/<name> walking up from the dependent), plus
// the root package.json, and flags semver-major (or 0.x minor) crossings and
// engines.node changes. Overrides are deliberately NOT applied: the declared
// range is what the dependent supports; an override is only reported as the
// likely cause. Pure functions; no network.
// =============================================================================

import semver from 'semver';

const DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];
// devDependencies are recorded in the lock only for the root and workspaces.
const ROOT_DEP_FIELDS = [...DEP_FIELDS, 'devDependencies'];
const RANGE_CHECKED_KINDS = new Set(['UPGRADE', 'DOWNGRADE', 'REPLACED', 'ADDED']);
const SEMVER_OPTS = { loose: true, includePrerelease: true };

const isInstallPath = (path) => path.startsWith('node_modules/') || path.includes('/node_modules/');
const pathName = (path) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);

/** Lock path of the package that `fromPath` would load as `name` (Node resolution), or null. */
export function resolveFrom(packages, fromPath, name) {
  let dir = fromPath;
  for (;;) {
    const candidate = dir === '' ? `node_modules/${name}` : `${dir}/node_modules/${name}`;
    if (packages[candidate]) return candidate;
    if (dir === '') return null;
    const idx = dir.lastIndexOf('/node_modules/');
    dir = idx >= 0 ? dir.slice(0, idx) : '';
  }
}

/**
 * The semver range in a dependency spec, or null when it is not checkable
 * (git, file, tarball URL, dist-tag). `npm:real@^1` yields `^1`.
 */
export function specRange(spec) {
  if (typeof spec !== 'string') return null;
  let s = spec.trim();
  if (s.startsWith('npm:')) {
    const at = s.lastIndexOf('@');
    s = at > 4 ? s.slice(at + 1) : '*';
  }
  if (s === '') return '*';
  return semver.validRange(s, SEMVER_OPTS) ? s : null;
}

/** Every package in `lock` (plus root package.json) whose dependency `name` resolves to `targetPath`. */
export function dependentsOf(lock, targetPath, name, rootPkg = null) {
  const out = [];
  for (const [path, node] of Object.entries(lock.packages)) {
    if (!node || node.link) continue;
    const fields = isInstallPath(path) ? DEP_FIELDS : ROOT_DEP_FIELDS;
    for (const field of fields) {
      const spec = node[field]?.[name];
      if (spec === undefined) continue;
      if (resolveFrom(lock.packages, path, name) !== targetPath) continue;
      out.push({ by: path === '' ? '(root lock entry)' : (node.name ?? pathName(path)), path, field, spec });
    }
  }
  if (rootPkg && targetPath === `node_modules/${name}`) {
    for (const field of ROOT_DEP_FIELDS) {
      const spec = rootPkg[field]?.[name];
      if (spec !== undefined) out.push({ by: 'package.json', path: '', field, spec });
    }
  }
  return out;
}

/** True when a -> b crosses a semver major, or a minor while the major is 0. */
export function crossesMajor(a, b) {
  const va = semver.valid(a ?? '');
  const vb = semver.valid(b ?? '');
  if (!va || !vb) return false;
  if (semver.major(va) !== semver.major(vb)) return true;
  return semver.major(va) === 0 && semver.minor(va) !== semver.minor(vb);
}

/** Root override(s) that apply to `name`, as `key: value` strings (for the report). */
export function overridesFor(overrides, name) {
  const out = [];
  const walk = (obj, prefix) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [key, value] of Object.entries(obj)) {
      const keyName = key.replace(/@[^@/]*$/, '') || key;
      if (key === name || keyName === name) {
        const v = typeof value === 'string' ? value : value?.['.'];
        if (typeof v === 'string') out.push(`${prefix}${key}: ${v}`);
      }
      if (value && typeof value === 'object') walk(value, `${prefix}${key} > `);
    }
  };
  walk(overrides, '');
  return out;
}

/** Concrete-or-range Node specs used by GitHub workflows (`node-version:` / `NODE_VERSION:`). */
export function workflowNodeVersions(workflowTexts) {
  const out = new Set();
  const line = /(?:node-version|NODE_VERSION)\s*:\s*(\[[^\]\n]*\]|['"]?[^'"\s,}]+['"]?)/g;
  for (const text of workflowTexts) {
    for (const m of text.matchAll(line)) {
      for (const raw of m[1].replace(/[[\]]/g, '').split(',')) {
        const v = raw.trim().replace(/^['"]|['"]$/g, '');
        if (v && !v.includes('$') && semver.validRange(v)) out.add(v);
      }
    }
  }
  return [...out].sort();
}

/** engines.node change for one transition, flagged when it excludes a CI Node spec or the root engines range. */
export function enginesChange(before, after, path, scope, { ciNodeVersions = [], rootEngines = null } = {}) {
  const from = before.packages[path]?.engines?.node ?? null;
  const to = after.packages[path]?.engines?.node ?? null;
  if (from === to || to === null) return null;
  const flags = [];
  if (semver.validRange(to)) {
    for (const v of ciNodeVersions) if (!semver.intersects(v, to)) flags.push(`excludes CI Node ${v}`);
    if (rootEngines && scope !== 'dev' && semver.validRange(rootEngines) && !semver.subset(rootEngines, to)) {
      flags.push(`narrower than package.json engines.node ${rootEngines}`);
    }
  } else {
    flags.push('engines.node is not a semver range');
  }
  return { from, to, flags };
}

/**
 * Attach `range` (and `engines`) evidence to every transition and summarise it.
 * Mutates nothing; returns `{ transitions, summary }`.
 */
export function checkRanges(beforeLock, afterLock, transitions, { rootPkg = null, ciNodeVersions = [] } = {}) {
  const rootEngines = rootPkg?.engines?.node ?? null;
  const overrides = rootPkg?.overrides ?? {};
  const out = transitions.map((t) => {
    const next = { ...t };
    const eng = t.to !== null ? enginesChange(beforeLock, afterLock, t.path, t.scope, { ciNodeVersions, rootEngines }) : null;
    if (eng) next.engines = eng;
    if (!RANGE_CHECKED_KINDS.has(t.kind) || t.to === null) return next;
    const dependents = dependentsOf(afterLock, t.path, t.name, rootPkg);
    const violations = [];
    const unverifiable = [];
    for (const d of dependents) {
      const range = specRange(d.spec);
      if (range === null) unverifiable.push(d);
      else if (!semver.valid(t.to) || !semver.satisfies(t.to, range, SEMVER_OPTS)) violations.push(d);
    }
    next.range = {
      dependents: dependents.length,
      violations: violations.map(({ by, field, spec }) => ({ by, field, spec })),
      unverifiable: unverifiable.map(({ by, field, spec }) => ({ by, field, spec })),
      majorBump: t.kind !== 'ADDED' && crossesMajor(t.from, t.to),
      overrides: violations.length ? overridesFor(overrides, t.name) : [],
    };
    return next;
  });
  const checked = out.filter((t) => t.range);
  const summary = {
    checked: checked.length,
    violations: checked.filter((t) => t.range.violations.length).length,
    majorBumps: checked.filter((t) => t.range.majorBump).length,
    unverifiable: checked.filter((t) => t.range.unverifiable.length).length,
    enginesChanged: out.filter((t) => t.engines).length,
    enginesFlagged: out.filter((t) => t.engines?.flags.length).length,
  };
  summary.inRange = summary.violations === 0 && summary.majorBumps === 0 && summary.unverifiable === 0;
  return { transitions: out, summary };
}

/** One-line, computed statement of the in-range claim for the report. */
export function inRangeStatement(summary) {
  if (!summary) return 'In-range status: not checked (the update did not run or its lockfile could not be read).';
  if (summary.checked === 0) return 'In-range status: no version changed, nothing to check.';
  if (summary.inRange) {
    return `In-range: all ${summary.checked} changed versions satisfy every range their dependents and package.json declare, ` +
      'and none crosses a major version (or a 0.x minor).';
  }
  const parts = [];
  if (summary.violations) parts.push(`${summary.violations} violate a declared range`);
  if (summary.majorBumps) parts.push(`${summary.majorBumps} cross a major version (or a 0.x minor)`);
  if (summary.unverifiable) parts.push(`${summary.unverifiable} have a dependent range that could not be checked`);
  return `**Not in range:** of ${summary.checked} changed versions, ${parts.join(', ')}.`;
}

/**
 * Reasons from the range evidence: `reject` blocks the run, `review` needs a human.
 * A major crossing that every dependent allows is rejected by the security bot
 * (ADR-115: major bumps stay manual) and only needs review in a human --all sweep.
 */
export function rangeFindings(transitions, mode) {
  const reject = [];
  const review = [];
  const move = (t) => `${t.name} ${t.from ?? '(new)'} -> ${t.to}`;
  for (const t of transitions) {
    if (RANGE_CHECKED_KINDS.has(t.kind) && t.to !== null && !t.range) reject.push(`${move(t)} has no range evidence`);
    if (!t.range) continue;
    for (const v of t.range.violations) {
      const cause = t.range.overrides.length ? ` (root override ${t.range.overrides.join(', ')})` : '';
      reject.push(`${move(t)} violates ${v.by} ${v.field} "${v.spec}"${cause}`);
    }
    if (t.range.majorBump) (mode === 'maintenance' ? review : reject).push(`${move(t)} crosses a major version`);
    if (t.range.unverifiable.length) review.push(`${move(t)}: ${t.range.unverifiable.map((d) => `${d.by} "${d.spec}"`).join(', ')} could not be checked`);
  }
  for (const t of transitions) {
    if (t.engines?.flags.length) review.push(`${t.name} engines.node ${t.engines.from ?? '(none)'} -> ${t.engines.to}: ${t.engines.flags.join('; ')}`);
  }
  return { reject, review };
}

/** Markdown sections for out-of-range transitions and engines.node changes (empty array when none). */
export function renderRangeSections(transitions, cell, codeCell) {
  const md = [];
  const bad = transitions.filter((t) => t.range && (t.range.violations.length || t.range.majorBump || t.range.unverifiable.length));
  if (bad.length) {
    md.push('', '## Out-of-range transitions', '');
    md.push('| Package | From | To | Major bump | Violated ranges | Unchecked ranges | Root override |');
    md.push('|---|---|---|---|---|---|---|');
    const list = (ds) => ds.map((d) => `${d.by} (${d.field}) ${d.spec}`).join('; ');
    for (const t of bad) {
      md.push(`| ${codeCell(t.name)} | ${cell(t.from)} | ${cell(t.to)} | ${t.range.majorBump ? 'yes' : 'no'} | ` +
        `${cell(list(t.range.violations))} | ${cell(list(t.range.unverifiable))} | ${cell(t.range.overrides.join(', '))} |`);
    }
  }
  const eng = transitions.filter((t) => t.engines);
  if (eng.length) {
    md.push('', '## engines.node changes', '');
    md.push('| Package | From | To | Scope | Flags |');
    md.push('|---|---|---|---|---|');
    for (const t of eng) md.push(`| ${codeCell(t.name)} | ${cell(t.engines.from)} | ${cell(t.engines.to)} | ${t.scope} | ${cell(t.engines.flags.join('; '))} |`);
  }
  return md;
}
