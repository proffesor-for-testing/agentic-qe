// PR #1732 follow-up: the scheduled updater reported "In-range only (no major
// bumps)" and ADMITTED hono 4.13.16 -> 5.0.6, although the only dependents of
// hono declare `^4.11.4` and `^4 || ^5.0.0-0`. A root override
// (`"hono": ">=4.13.5"`) let npm pick 5.x. These tests pin the range check that
// now proves the in-range claim. Fixtures live in temp dirs; npm is a stub.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error — .mjs sibling script, no type decls
import { checkRanges, crossesMajor, dependentsOf, inRangeStatement, resolveFrom, specRange, workflowNodeVersions } from '../../../scripts/dependency-range-check.mjs';
// @ts-expect-error — .mjs sibling script, no type decls
import { classifyTransitions, decideDisposition, parseLock, renderMarkdown } from '../../../scripts/dependency-update.mjs';

type Pkgs = Record<string, Record<string, unknown>>;
const lockText = (packages: Pkgs) =>
  JSON.stringify({ name: 'fx', version: '1.0.0', lockfileVersion: 3, requires: true, packages }, null, 2);
const reg = (name: string, version: string, extra: Record<string, unknown> = {}) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
  integrity: `sha512-${name}-${version}`,
  ...extra,
});

const ROOT = { name: 'fx', version: '1.0.0', devDependencies: { '@modelcontextprotocol/sdk': '^1.0.0' } };
const ROOT_PKG = { name: 'fx', version: '1.0.0', devDependencies: ROOT.devDependencies, overrides: { hono: '>=4.13.5' }, engines: { node: '>=22.13.0' } };
const deps1732 = (honoVersion: string, honoEngines: string) => lockText({
  '': ROOT,
  'node_modules/@modelcontextprotocol/sdk': reg('@modelcontextprotocol/sdk', '1.32.2', { dev: true, dependencies: { hono: '^4.11.4', '@hono/node-server': '^2.0.0' } }),
  'node_modules/@hono/node-server': reg('@hono/node-server', '2.1.6', { dev: true, peerDependencies: { hono: '^4 || ^5.0.0-0' }, engines: { node: '>=20' } }),
  'node_modules/hono': reg('hono', honoVersion, { dev: true, engines: { node: honoEngines } }),
});
// The #1732 shape and its in-range alternative (the advisory is fixed in 4.13.26).
const BEFORE = deps1732('4.13.16', '>=16.9.0');
const AFTER_MAJOR = deps1732('5.0.6', '>=22.12.0');
const AFTER_IN_RANGE = deps1732('4.13.28', '>=16.9.0');

const check = (before: string, after: string, opts: Record<string, unknown> = { rootPkg: ROOT_PKG }) =>
  checkRanges(parseLock(before), parseLock(after), classifyTransitions(before, after), opts);
const okAudit = { ok: true, findings: [], totals: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } };
const decide = (transitions: unknown[], mode = 'security') => decideDisposition({
  mode, command: { status: 0, signal: null }, lockChanged: true, transitions, auditBefore: okAudit, auditAfter: okAudit, droppedOptionals: [],
});

describe('resolveFrom / dependentsOf (Node resolution over lock paths)', () => {
  const packages = parseLock(lockText({
    '': { name: 'fx', dependencies: { a: '^1.0.0', b: '^1.0.0' } },
    'node_modules/a': reg('a', '1.0.0', { dependencies: { c: '^1.0.0' } }),
    'node_modules/a/node_modules/c': reg('c', '1.2.0'),
    'node_modules/b': reg('b', '1.0.0', { dependencies: { c: '^2.0.0' } }),
    'node_modules/c': reg('c', '2.0.0'),
    'packages/ws': { name: 'ws-pkg', version: '0.0.0', devDependencies: { c: '^2.1.0' } },
  })).packages;

  it('should_resolveNestedCopyFirst_when_dependentHasOwnNodeModules', () => {
    expect(resolveFrom(packages, 'node_modules/a', 'c')).toBe('node_modules/a/node_modules/c');
    expect(resolveFrom(packages, 'node_modules/b', 'c')).toBe('node_modules/c');
    expect(resolveFrom(packages, 'packages/ws', 'c')).toBe('node_modules/c');
    expect(resolveFrom(packages, 'node_modules/a', 'missing')).toBeNull();
  });

  it('should_onlyCountDependentsThatLoadThatCopy_when_aNameHasSeveralCopies', () => {
    const lock = { packages };
    expect(dependentsOf(lock, 'node_modules/c', 'c').map((d: any) => d.by).sort()).toEqual(['b', 'ws-pkg']);
    expect(dependentsOf(lock, 'node_modules/a/node_modules/c', 'c').map((d: any) => d.by)).toEqual(['a']);
  });

  it('should_includeRootPackageJsonRange_when_targetIsTheHoistedDirectDep', () => {
    const ds = dependentsOf({ packages }, 'node_modules/a', 'a', { dependencies: { a: '~1.0.0' } });
    expect(ds.map((d: any) => `${d.by}:${d.spec}`)).toEqual(['(root lock entry):^1.0.0', 'package.json:~1.0.0']);
  });
});

describe('specRange / crossesMajor', () => {
  it('should_extractCheckableRanges_when_specIsSemverOrAlias', () => {
    expect(specRange('^4.11.4')).toBe('^4.11.4');
    expect(specRange('^4 || ^5.0.0-0')).toBe('^4 || ^5.0.0-0');
    expect(specRange('npm:@scope/real@^1.2.0')).toBe('^1.2.0');
    expect(specRange('')).toBe('*');
  });

  it('should_returnNull_when_specIsGitFileUrlOrTag', () => {
    for (const s of ['git+https://github.com/x/y.git', 'file:../y', 'https://x/y.tgz', 'latest', 'next']) expect(specRange(s), s).toBeNull();
  });

  it('should_flagMajorAndZeroMinorCrossings_when_versionsDiffer', () => {
    expect(crossesMajor('4.13.16', '5.0.6')).toBe(true);
    expect(crossesMajor('0.6.0', '0.7.0')).toBe(true);
    expect(crossesMajor('2.0.0', '1.9.0')).toBe(true);
    expect(crossesMajor('4.13.16', '4.13.28')).toBe(false);
    expect(crossesMajor('0.6.0', '0.6.1')).toBe(false);
  });
});

describe('checkRanges (#1732)', () => {
  it('should_reportViolationMajorBumpAndOverride_when_auditFixMovesHonoTo5', () => {
    const { transitions, summary } = check(BEFORE, AFTER_MAJOR);
    const hono = transitions.find((t: any) => t.name === 'hono');
    expect(hono.range.violations).toEqual([{ by: '@modelcontextprotocol/sdk', field: 'dependencies', spec: '^4.11.4' }]);
    expect(hono.range.dependents).toBe(2); // @hono/node-server's `^4 || ^5.0.0-0` is satisfied
    expect(hono.range.majorBump).toBe(true);
    expect(hono.range.overrides).toEqual(['hono: >=4.13.5']);
    expect(hono.engines).toEqual({ from: '>=16.9.0', to: '>=22.12.0', flags: [] });
    expect(summary).toMatchObject({ checked: 1, violations: 1, majorBumps: 1, inRange: false, enginesChanged: 1 });
  });

  it('should_passTheCheck_when_honoStaysInsideTheDeclaredRanges', () => {
    const { transitions, summary } = check(BEFORE, AFTER_IN_RANGE);
    expect(transitions[0].range).toMatchObject({ dependents: 2, violations: [], majorBump: false });
    expect(summary.inRange).toBe(true);
  });

  it('should_reportViolation_when_directDepLeavesPackageJsonRange', () => {
    const before = lockText({ '': { name: 'fx', dependencies: { d: '^1.0.0' } }, 'node_modules/d': reg('d', '1.0.0') });
    const after = lockText({ '': { name: 'fx', dependencies: { d: '^1.0.0' } }, 'node_modules/d': reg('d', '1.5.0') });
    const { transitions } = check(before, after, { rootPkg: { dependencies: { d: '~1.0.0' } } });
    expect(transitions[0].range.violations).toEqual([{ by: 'package.json', field: 'dependencies', spec: '~1.0.0' }]);
  });

  it('should_markUnverifiable_when_aDependentUsesAGitOrTagSpec', () => {
    const before = lockText({ '': { name: 'fx' }, 'node_modules/p': reg('p', '1.0.0', { dependencies: { q: 'latest' } }), 'node_modules/q': reg('q', '1.0.0') });
    const after = lockText({ '': { name: 'fx' }, 'node_modules/p': reg('p', '1.0.0', { dependencies: { q: 'latest' } }), 'node_modules/q': reg('q', '1.0.1') });
    const { transitions, summary } = check(before, after);
    expect(transitions.find((t: any) => t.name === 'q').range.unverifiable).toHaveLength(1);
    expect(summary.inRange).toBe(false);
    expect(decide(transitions).disposition).toBe('REVIEW_REQUIRED');
  });

  it('should_flagEnginesChange_when_newEnginesExcludeACiNodeVersion', () => {
    const { transitions, summary } = check(BEFORE, AFTER_IN_RANGE.replace('>=16.9.0', '>=25.0.0'), { rootPkg: ROOT_PKG, ciNodeVersions: ['24.22.1'] });
    expect(transitions[0].engines.flags).toEqual(['excludes CI Node 24.22.1']);
    expect(summary.enginesFlagged).toBe(1);
    const d = decide(transitions);
    expect(d.disposition).toBe('REVIEW_REQUIRED');
    expect(d.reasons.join(' ')).toContain('engines.node >=16.9.0 -> >=25.0.0');
  });

  it('should_flagProdEnginesNarrowerThanRootEngines_when_scopeIsNotDev', () => {
    const prod = (e: string) => lockText({ '': { name: 'fx', dependencies: { r: '^1.0.0' } }, 'node_modules/r': reg('r', e === 'old' ? '1.0.0' : '1.0.1', { engines: { node: e === 'old' ? '>=18' : '>=23' } }) });
    const { transitions } = check(prod('old'), prod('new'), { rootPkg: { engines: { node: '>=22.13.0' } } });
    expect(transitions[0].engines.flags).toEqual(['narrower than package.json engines.node >=22.13.0']);
  });
});

describe('decideDisposition with range evidence', () => {
  it('should_reject_when_aChangedVersionViolatesADeclaredRange', () => {
    const d = decide(check(BEFORE, AFTER_MAJOR).transitions);
    expect(d.disposition).toBe('REJECTED');
    expect(d.reasons[0]).toBe('hono 4.13.16 -> 5.0.6 violates @modelcontextprotocol/sdk dependencies "^4.11.4" (root override hono: >=4.13.5)');
    expect(d.reasons).toContain('hono 4.13.16 -> 5.0.6 crosses a major version');
  });

  it('should_rejectInSecurityModeButReviewInMaintenance_when_majorCrossingIsAllowedByEveryRange', () => {
    const allowsAll = (v: string) => lockText({ '': { name: 'fx' }, 'node_modules/s': reg('s', '1.0.0', { dependencies: { m: '>=1' } }), 'node_modules/m': reg('m', v) });
    const { transitions } = check(allowsAll('1.4.0'), allowsAll('2.0.0'));
    expect(transitions.find((t: any) => t.name === 'm').range.violations).toEqual([]);
    expect(decide(transitions, 'security').disposition).toBe('REJECTED');
    expect(decide(transitions, 'maintenance').disposition).toBe('REVIEW_REQUIRED');
  });

  it('should_reject_when_aTransitionCarriesNoRangeEvidence', () => {
    const d = decide([{ kind: 'UPGRADE', name: 'x', from: '1.0.0', to: '1.0.1' }]);
    expect(d.disposition).toBe('REJECTED');
    expect(d.reasons).toEqual(['x 1.0.0 -> 1.0.1 has no range evidence']);
  });

  it('should_admit_when_everyTransitionIsInRange', () => {
    expect(decide(check(BEFORE, AFTER_IN_RANGE).transitions)).toEqual({ disposition: 'ADMITTED', reasons: [] });
  });
});

describe('inRangeStatement / renderMarkdown', () => {
  const report = (after: string, disposition: string) => {
    const { transitions, summary } = check(BEFORE, after);
    return renderMarkdown({
      mode: 'security', disposition, reasons: [], command: { argv: ['npm', 'audit', 'fix', '--package-lock-only'], status: 0, signal: null },
      transitions, counts: { UPGRADE: 1, DOWNGRADE: 0, ADDED: 0, REMOVED: 0, REPLACED: 0 }, rangeCheck: summary,
      audit: { before: { usable: true, critical: 0, high: 0, moderate: 0, low: 0 }, after: { usable: true, critical: 0, high: 0, moderate: 0, low: 0 } },
      optionalDeps: { tracked: 0, dropped: [] },
    });
  };

  it('should_neverClaimInRange_when_theCheckFoundAViolation', () => {
    const md = report(AFTER_MAJOR, 'REJECTED');
    expect(md).not.toMatch(/In-range only|In-range:/);
    expect(md).toContain('**Not in range:** of 1 changed versions, 1 violate a declared range, 1 cross a major version (or a 0.x minor).');
    expect(md).toContain('## Out-of-range transitions');
    expect(md).toContain('@modelcontextprotocol/sdk (dependencies) ^4.11.4');
    expect(md).toContain('## engines.node changes');
    expect(md).toContain('| `hono` | >=16.9.0 | >=22.12.0 | dev |');
  });

  it('should_stateTheComputedInRangeClaim_when_everyCheckPasses', () => {
    const md = report(AFTER_IN_RANGE, 'ADMITTED');
    expect(md).toContain('In-range: all 1 changed versions satisfy every range');
    expect(md).not.toContain('## Out-of-range transitions');
  });

  it('should_sayNotChecked_when_thereIsNoRangeEvidence', () => {
    expect(inRangeStatement(null)).toMatch(/not checked/);
  });
});

describe('workflowNodeVersions', () => {
  it('should_collectLiteralNodeSpecs_when_workflowsUseEnvMatrixOrInlineForms', () => {
    const yml = [
      "env:\n  NODE_VERSION: '24.22.1'\n",
      "      - uses: actions/setup-node@v7\n        with: { node-version: '22.23.4', cache: 'npm' }\n",
      "    strategy:\n      matrix:\n        node-version: ['20', \"22\"]\n",
      '        node-version: ${{ env.NODE_VERSION }}\n',
    ];
    expect(workflowNodeVersions(yml)).toEqual(['20', '22', '22.23.4', '24.22.1']);
  });
});

// ---------------------------------------------------------------------------
// main() end to end with a stub npm that writes the #1732 lockfile.
// ---------------------------------------------------------------------------
const SCRIPT_DIR = resolve(process.cwd(), 'scripts');

describe.skipIf(process.platform === 'win32')('dependency-update main (#1732, stub npm)', () => {
  let dir: string;

  function runWith(afterLock: string) {
    const bin = join(dir, 'bin');
    writeFileSync(join(dir, 'package-lock.json'), BEFORE);
    writeFileSync(join(dir, 'after.json'), afterLock);
    writeFileSync(join(dir, 'audit.json'), JSON.stringify({ vulnerabilities: {}, metadata: { vulnerabilities: okAudit.totals } }));
    writeFileSync(join(bin, 'npm'), [
      '#!/usr/bin/env bash',
      'case "$*" in',
      '  "audit fix --package-lock-only") cp after.json package-lock.json; exit 0;;',
      '  "audit --json") cat audit.json; exit 0;;',
      '  *) echo "stub npm: unexpected $*" >&2; exit 2;;',
      'esac',
    ].join('\n'));
    chmodSync(join(bin, 'npm'), 0o755);
    const r = spawnSync(process.execPath, [join(dir, 'scripts', 'dependency-update.mjs')], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, 'gh-output'), GITHUB_ACTIONS: '' },
    });
    const reportPath = join(dir, 'reports', 'dependency-update.json');
    return {
      status: r.status,
      stderr: r.stderr,
      report: existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null,
      md: existsSync(join(dir, 'reports', 'dependency-update.md')) ? readFileSync(join(dir, 'reports', 'dependency-update.md'), 'utf8') : '',
      ghOutput: existsSync(join(dir, 'gh-output')) ? readFileSync(join(dir, 'gh-output'), 'utf8') : '',
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aqe-1732-'));
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'scripts'));
    for (const f of ['dependency-update.mjs', 'dependency-audit.mjs', 'dependency-range-check.mjs']) cpSync(join(SCRIPT_DIR, f), join(dir, 'scripts', f));
    symlinkSync(resolve(process.cwd(), 'node_modules'), join(dir, 'node_modules'), 'dir');
    writeFileSync(join(dir, 'package.json'), JSON.stringify(ROOT_PKG));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('should_rejectRestoreAndOpenNoPr_when_auditFixMovesATransitiveOutOfItsDependentsRange', () => {
    const { status, stderr, report, md, ghOutput } = runWith(AFTER_MAJOR);
    expect(status).toBe(1);
    expect(report.disposition).toBe('REJECTED');
    expect(ghOutput).toContain('disposition=REJECTED'); // the workflow's PR step refuses this disposition
    expect(readFileSync(join(dir, 'package-lock.json'), 'utf8')).toBe(BEFORE);
    expect(report.rangeCheck).toMatchObject({ violations: 1, majorBumps: 1, inRange: false });
    expect(stderr).toContain('hono 4.13.16 -> 5.0.6 violates @modelcontextprotocol/sdk dependencies "^4.11.4" (root override hono: >=4.13.5)');
    expect(md).not.toMatch(/In-range only|In-range:/);
    expect(md).toContain('## Out-of-range transitions');
  });

  it('should_admitWithComputedClaim_when_theUpdateStaysInRange', () => {
    const { status, report, md } = runWith(AFTER_IN_RANGE);
    expect(status).toBe(0);
    expect(report.disposition).toBe('ADMITTED');
    expect(readFileSync(join(dir, 'package-lock.json'), 'utf8')).toBe(AFTER_IN_RANGE);
    expect(md).toContain('In-range: all 1 changed versions satisfy every range');
  });
});
