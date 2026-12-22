/**
 * #1591: TRUST-TIERS.md badges come from SKILL.md frontmatter `trust_tier`,
 * the same source as trust-tier-manifest.json, never from which validation
 * files exist. Previously the badges counted 44 tier-3 skills while the
 * generated manifest counted a different set.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildManifest, generateBadges } from '../../../scripts/update-skill-manifest';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '../../..');
const gen = require(path.join(ROOT, 'scripts/generate-trust-tier-manifest.cjs')) as {
  buildManifest: (dir: string) => { summary: Record<string, number>; skills: Record<string, { trustTier: number }> };
};

describe('TRUST-TIERS.md badges', () => {
  const badges = buildManifest(ROOT);
  const manifest = gen.buildManifest(path.join(ROOT, '.claude/skills'));

  it('should_countTheSameTiersAsTrustTierManifest', () => {
    expect(badges.summary).toEqual(manifest.summary);
    const tiers = Object.fromEntries(badges.skills.map((s) => [s.name, s.trustTier]));
    expect(tiers).toEqual(Object.fromEntries(Object.entries(manifest.skills).map(([k, v]) => [k, v.trustTier])));
  });

  it.each(['.claude/skills', 'assets/skills'])(
    'should_beUpToDate_%s/TRUST-TIERS.md (run npm run skills:update-badges)',
    (tree) => {
      const expected = generateBadges(buildManifest(ROOT, undefined, tree));
      expect(fs.readFileSync(path.join(ROOT, tree, 'TRUST-TIERS.md'), 'utf8')).toBe(expected);
      expect(buildManifest(ROOT, undefined, tree).summary).toEqual(
        gen.buildManifest(path.join(ROOT, tree)).summary
      );
    }
  );

  it('should_notInferTiersFromFilePresence', () => {
    // technical-writing has an eval suite but frontmatter trust_tier 1 (no validator yet).
    expect(badges.skills.find((s) => s.name === 'technical-writing')?.trustTier).toBe(1);
  });
});

describe('shipped SKILL.md copies (#1591)', () => {
  it('should_matchTheSourceByteForByte_forEverySkillInAssets', () => {
    const differing = fs
      .readdirSync(path.join(ROOT, 'assets/skills'))
      .filter((s) => fs.existsSync(path.join(ROOT, 'assets/skills', s, 'SKILL.md')))
      .filter((s) => fs.existsSync(path.join(ROOT, '.claude/skills', s, 'SKILL.md')))
      .filter(
        (s) =>
          fs.readFileSync(path.join(ROOT, 'assets/skills', s, 'SKILL.md'), 'utf8') !==
          fs.readFileSync(path.join(ROOT, '.claude/skills', s, 'SKILL.md'), 'utf8')
      );
    expect(differing).toEqual([]);
  });
});
