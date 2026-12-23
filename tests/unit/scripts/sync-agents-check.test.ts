/**
 * #1544 (eval plan A0): scripts/sync-agents-check.cjs must compare the repo's
 * own source agents against their asset copies, and fail when they drift.
 * Previously REPO_ROOT pointed at the repo's parent, so nothing was compared.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SCRIPT = path.resolve(__dirname, '../../../scripts/sync-agents-check.cjs');
const { checkAgentsSync, REPO_ROOT } = require(SCRIPT) as {
  checkAgentsSync: (root: string) => { checked: number; outOfSync: string[]; error?: string };
  REPO_ROOT: string;
};

function makeFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-sync-agents-'));
  for (const base of ['.claude/agents/v3', 'assets/agents/v3']) {
    fs.mkdirSync(path.join(root, base, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(root, base, 'qe-alpha.md'), '# alpha\n');
    fs.writeFileSync(path.join(root, base, 'subagents', 'qe-beta.md'), '# beta\n');
  }
  // Non-QE agents are not shipped and must be ignored.
  fs.writeFileSync(path.join(root, '.claude/agents/v3', 'v3-internal.md'), '# internal\n');
  return root;
}

function runCli(root: string) {
  return spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' });
}

describe('sync-agents-check', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('should_resolveRepoRoot_toThisRepository', () => {
    expect(REPO_ROOT).toBe(path.resolve(__dirname, '../../..'));
    expect(fs.existsSync(path.join(REPO_ROOT, 'package.json'))).toBe(true);
  });

  it('should_pass_when_sourceAndAssetCopiesMatch', () => {
    const root = makeFixture();
    dirs.push(root);

    expect(checkAgentsSync(root)).toEqual({ checked: 2, outOfSync: [] });
    const res = runCli(root);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('All 2 agent file(s) in sync');
  });

  it('should_fail_when_anAssetCopyDiffersFromItsSource', () => {
    const root = makeFixture();
    dirs.push(root);
    fs.writeFileSync(path.join(root, 'assets/agents/v3/qe-alpha.md'), '# alpha (stale)\n');

    expect(checkAgentsSync(root).outOfSync).toEqual(['qe-alpha.md']);
    const res = runCli(root);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('Out of sync: qe-alpha.md');
  });

  it('should_fail_when_aSubagentCopyIsMissing', () => {
    const root = makeFixture();
    dirs.push(root);
    fs.rmSync(path.join(root, 'assets/agents/v3/subagents/qe-beta.md'));

    expect(checkAgentsSync(root).outOfSync).toEqual(['subagents/qe-beta.md']);
    expect(runCli(root).status).toBe(1);
  });

  it('should_fail_when_thereIsNothingToCompare', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-sync-agents-empty-'));
    dirs.push(root);

    const res = runCli(root);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('source agents directory not found');
  });
});
