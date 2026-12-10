/**
 * #1544 (eval plan A0): trust-tier-manifest.json is generated from SKILL.md
 * frontmatter and must match it. Previously both manifests were hand-maintained
 * and disagreed with frontmatter for ~60 skills, and validate-tier3.cjs
 * hard-coded 3 skills.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import YAML from 'yaml';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(ROOT, 'scripts/generate-trust-tier-manifest.cjs');
const gen = require(SCRIPT) as {
  PLATFORM_SKILL_PREFIXES: string[];
  buildManifest: (dir: string) => {
    summary: Record<string, number>;
    skillsByTier: Record<string, string[]>;
    skills: Record<string, { trustTier: number; validation: { status: string } }>;
  };
  serialize: (m: unknown) => string;
  readTier3Skills: (dir: string) => string[];
};

const PLATFORM = /^(v3-|flow-nexus-|agentdb-|reasoningbank-|swarm-)/;

/** Independent frontmatter read (does not reuse the generator's parser). */
function frontmatterTiers(skillsDir: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of fs.readdirSync(skillsDir)) {
    if (name.startsWith('.') || PLATFORM.test(name)) continue;
    const md = path.join(skillsDir, name, 'SKILL.md');
    if (!fs.existsSync(md)) continue;
    const block = fs.readFileSync(md, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const fm = block ? YAML.parse(block[1]) ?? {} : {};
    out[name] = fm.trust_tier === undefined ? 0 : Number(fm.trust_tier);
  }
  return out;
}

describe.each(['.claude/skills', 'assets/skills'])('committed %s/trust-tier-manifest.json', (rel) => {
  const dir = path.join(ROOT, rel);
  const manifestPath = path.join(dir, 'trust-tier-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  it('should_beExactlyWhatTheGeneratorProduces', () => {
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(gen.serialize(gen.buildManifest(dir)));
  });

  it('should_matchSkillMdFrontmatterTiers', () => {
    const fromManifest = Object.fromEntries(
      Object.entries(manifest.skills as Record<string, { trustTier: number }>).map(([k, v]) => [k, v.trustTier])
    );
    expect(fromManifest).toEqual(frontmatterTiers(dir));
  });

  it('should_excludeClaudeFlowPlatformSkills', () => {
    expect(Object.keys(manifest.skills).filter((n) => PLATFORM.test(n))).toEqual([]);
  });

  it('should_haveConsistentTierListsAndSummary', () => {
    for (const t of [0, 1, 2, 3]) {
      const names = Object.entries(manifest.skills as Record<string, { trustTier: number }>)
        .filter(([, v]) => v.trustTier === t)
        .map(([k]) => k)
        .sort();
      expect(manifest.skillsByTier[`tier${t}`]).toEqual(names);
      expect(manifest.summary[`tier${t}`]).toBe(names.length);
    }
  });
});

describe('generate-trust-tier-manifest (fixture)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function fixture(skills: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-tier-manifest-'));
    dirs.push(dir);
    for (const [name, frontmatter] of Object.entries(skills)) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\n${frontmatter}\n---\n\n# ${name}\n`);
    }
    return dir;
  }

  it('should_takeTiersFromFrontmatter_defaultingMissingToZero_andSkipPlatformSkills', () => {
    const dir = fixture({
      alpha: 'name: alpha\ntrust_tier: 3',
      beta: 'name: beta',
      'v3-platform': 'name: v3-platform\ntrust_tier: 3',
      'swarm-thing': 'name: swarm-thing\ntrust_tier: 2',
    });

    const m = gen.buildManifest(dir);

    expect(m.skillsByTier).toEqual({ tier3: ['alpha'], tier2: [], tier1: [], tier0: ['beta'] });
    expect(m.summary.total).toBe(2);
  });

  it('should_neverClaimPassing_withoutFrontmatterEvidence', () => {
    const dir = fixture({
      alpha: 'name: alpha\ntrust_tier: 3',
      beta: 'name: beta\ntrust_tier: 3\nvalidation:\n  validation_status: failing',
    });

    const m = gen.buildManifest(dir);

    expect(m.skills.alpha.validation.status).toBe('unknown');
    expect(m.skills.beta.validation.status).toBe('failing');
  });

  it('should_reject_anInvalidTier', () => {
    const dir = fixture({ alpha: 'name: alpha\ntrust_tier: 7' });
    expect(() => gen.buildManifest(dir)).toThrow(/invalid trust_tier/);
  });

  it('should_failCheck_when_frontmatterChangesWithoutRegenerating', () => {
    const dir = fixture({ alpha: 'name: alpha\ntrust_tier: 3' });
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [SCRIPT, '--skills-dir', dir, ...args], { encoding: 'utf8' });

    expect(run().status).toBe(0);
    expect(run('--check').status).toBe(0);
    expect(gen.readTier3Skills(dir)).toEqual(['alpha']);

    fs.writeFileSync(path.join(dir, 'alpha', 'SKILL.md'), '---\nname: alpha\ntrust_tier: 2\n---\n');
    const stale = run('--check');
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('STALE');
  });
});
