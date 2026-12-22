#!/usr/bin/env npx tsx
/**
 * Update Skill Manifest
 * ADR-056: trust-tier summary and TRUST-TIERS.md badges.
 *
 * Tiers come from SKILL.md frontmatter `trust_tier` only, read through
 * scripts/generate-trust-tier-manifest.cjs (#1591), so the badges always agree
 * with trust-tier-manifest.json. `--check` exits 1 when TRUST-TIERS.md is stale.
 *
 * Usage:
 *   npx tsx scripts/update-skill-manifest.ts
 *   npx tsx scripts/update-skill-manifest.ts --skill security-testing
 *   npx tsx scripts/update-skill-manifest.ts --generate-badges
 *   npx tsx scripts/update-skill-manifest.ts --check
 *   npx tsx scripts/update-skill-manifest.ts --dry-run
 *   npx tsx scripts/update-skill-manifest.ts --verbose
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

// ============================================================================
// TYPES
// ============================================================================

interface ValidationConfig {
  schemaPath?: string;
  validatorPath?: string;
  evalPath?: string;
  lastValidated?: string;
  status: 'passing' | 'failing' | 'unknown' | 'skipped';
  passRate?: number;
  criticalPassRate?: number;
}

interface SkillManifestEntry {
  name: string;
  description?: string;
  category?: string;
  trustTier: number;
  validation: ValidationConfig;
  file: string;
  tokenEstimate?: number;
  tags?: string[];
  priority?: string;
  lastUpdated?: string;
}

interface TrustTierSummary {
  tier0: number;
  tier1: number;
  tier2: number;
  tier3: number;
  total: number;
}

interface SkillManifestOutput {
  version: string;
  generator: string;
  trustTierPolicy: string;
  skills: SkillManifestEntry[];
  summary: TrustTierSummary;
  validationStatus: {
    passing: number;
    failing: number;
    unknown: number;
    skipped: number;
  };
}

// ============================================================================
// CONSTANTS
// ============================================================================

const SKILLS_DIR = '.claude/skills';
/** Skill trees that carry a TRUST-TIERS.md, each generated from its own SKILL.md files. */
export const BADGE_TREES = ['.claude/skills', 'assets/skills'];
const TRUST_TIERS_FILE = 'TRUST-TIERS.md';
const VERSION = '2.0.0';

// Trust tier descriptions for documentation
const TRUST_TIER_DESCRIPTIONS: Record<number, string> = {
  0: 'Advisory - SKILL.md only, no validation',
  1: 'Structured - Has JSON output schema',
  2: 'Validated - Has executable validator script',
  3: 'Verified - Has evaluation test suite'
};

// ============================================================================
// MANIFEST (from SKILL.md frontmatter, via the trust-tier manifest generator)
// ============================================================================

interface GeneratedEntry {
  trustTier: number;
  category?: string;
  priority?: string;
  validation: ValidationConfig;
  file: string;
  tokenEstimate?: number;
  tags?: string[];
  lastUpdated?: string;
}

const generator = createRequire(import.meta.url)('./generate-trust-tier-manifest.cjs') as {
  buildManifest(skillsDir: string): { skills: Record<string, GeneratedEntry> };
};

/**
 * Get the project root directory
 */
function getProjectRoot(): string {
  let dir = process.cwd();
  while (dir !== '/') {
    if (existsSync(join(dir, 'package.json'))) {
      return dir;
    }
    dir = dirname(dir);
  }
  return process.cwd();
}

/**
 * Build the badge manifest from the same source as trust-tier-manifest.json:
 * SKILL.md frontmatter `trust_tier` (missing = 0) and `validation.*`, read by
 * scripts/generate-trust-tier-manifest.cjs (#1591). Tiers are never inferred
 * from which files exist, so TRUST-TIERS.md cannot disagree with the manifest.
 * Claude Flow platform skills are excluded, as in the manifest.
 */
export function buildManifest(
  projectRoot: string,
  filterSkill?: string,
  skillsDir: string = SKILLS_DIR
): SkillManifestOutput {
  const skillsPath = join(projectRoot, skillsDir);
  if (!existsSync(skillsPath)) {
    console.error(`Skills directory not found: ${skillsPath}`);
    process.exit(1);
  }

  const skills: SkillManifestEntry[] = Object.entries(generator.buildManifest(skillsPath).skills)
    .filter(([name]) => !filterSkill || name === filterSkill)
    .map(([name, e]) => ({ name, ...e }));

  // Sort by trust tier (descending) then name
  skills.sort((a, b) => (b.trustTier !== a.trustTier ? b.trustTier - a.trustTier : a.name.localeCompare(b.name)));

  const summary: TrustTierSummary = { tier0: 0, tier1: 0, tier2: 0, tier3: 0, total: skills.length };
  const validationStatus = { passing: 0, failing: 0, unknown: 0, skipped: 0 };
  for (const skill of skills) {
    summary[`tier${skill.trustTier}` as 'tier0' | 'tier1' | 'tier2' | 'tier3']++;
    validationStatus[skill.validation.status]++;
  }

  return {
    version: VERSION,
    generator: 'update-skill-manifest.ts',
    trustTierPolicy: 'ADR-056',
    skills,
    summary,
    validationStatus,
  };
}

/**
 * Generate trust tier badges markdown
 */
export function generateBadges(manifest: SkillManifestOutput): string {
  const { summary, validationStatus, skills } = manifest;

  // Get tier 3 skills for the table
  const tier3Skills = skills.filter(s => s.trustTier === 3);
  const tier2Skills = skills.filter(s => s.trustTier === 2);
  const tier1Skills = skills.filter(s => s.trustTier === 1);

  const badge = (label: string, value: number, color: string) =>
    `![${label}](https://img.shields.io/badge/${encodeURIComponent(label)}-${value}-${color})`;

  return `# Trust Tier Badges

> Generated from SKILL.md frontmatter \`trust_tier\` (the same source as trust-tier-manifest.json).
> Do not edit by hand: run \`npm run skills:update-badges\` in an agentic-qe checkout.
> Policy: ADR-056 - Trust But Verify

## Overview

${badge('Tier 3 (Verified)', summary.tier3, 'brightgreen')}
${badge('Tier 2 (Validated)', summary.tier2, 'green')}
${badge('Tier 1 (Structured)', summary.tier1, 'yellow')}
${badge('Tier 0 (Advisory)', summary.tier0, 'lightgrey')}

**Total Skills**: ${summary.total}

## Trust Tier Distribution

| Tier | Count | Description |
|------|-------|-------------|
| 3 - Verified | ${summary.tier3} | Full evaluation test suite |
| 2 - Validated | ${summary.tier2} | Has executable validator |
| 1 - Structured | ${summary.tier1} | Has JSON output schema |
| 0 - Advisory | ${summary.tier0} | SKILL.md only |

## Validation Status

| Status | Count |
|--------|-------|
| Passing | ${validationStatus.passing} |
| Failing | ${validationStatus.failing} |
| Unknown | ${validationStatus.unknown} |
| Skipped | ${validationStatus.skipped} |

---

## Tier 3 Skills (Fully Verified)

These skills have complete validation infrastructure: JSON schema, validator script, and evaluation test suite.

| Skill | Category | Schema | Validator | Eval Suite | Status |
|-------|----------|--------|-----------|------------|--------|
${tier3Skills.map(s => {
  const schema = s.validation.schemaPath ? '`schemas/output.json`' : '-';
  const validator = s.validation.validatorPath ? '`' + s.validation.validatorPath + '`' : '-';
  const evalSuite = s.validation.evalPath ? '`' + s.validation.evalPath + '`' : '-';
  const status = s.validation.status === 'passing' ? 'Passing' :
                 s.validation.status === 'failing' ? 'Failing' :
                 s.validation.status === 'unknown' ? 'Unknown' : 'Skipped';
  return `| ${s.name} | ${s.category || '-'} | ${schema} | ${validator} | ${evalSuite} | ${status} |`;
}).join('\n')}

---

## Tier 2 Skills (Validated)

These skills have a validator script but no evaluation test suite yet.

| Skill | Category | Schema | Validator | Status |
|-------|----------|--------|-----------|--------|
${tier2Skills.map(s => {
  const schema = s.validation.schemaPath ? '`schemas/output.json`' : '-';
  const validator = s.validation.validatorPath ? '`' + s.validation.validatorPath + '`' : '-';
  const status = s.validation.status === 'passing' ? 'Passing' :
                 s.validation.status === 'failing' ? 'Failing' :
                 s.validation.status === 'unknown' ? 'Unknown' : 'Skipped';
  return `| ${s.name} | ${s.category || '-'} | ${schema} | ${validator} | ${status} |`;
}).join('\n') || '| (none) | - | - | - | - |'}

---

## Tier 1 Skills (Structured)

These skills have a JSON output schema but no validator yet.

| Skill | Category | Schema |
|-------|----------|--------|
${tier1Skills.map(s => {
  const schema = s.validation.schemaPath ? '`schemas/output.json`' : '-';
  return `| ${s.name} | ${s.category || '-'} | ${schema} |`;
}).join('\n') || '| (none) | - | - |'}

---

## Upgrading Skills

To upgrade a skill to a higher trust tier:

### Tier 0 -> Tier 1 (Add Schema)
1. Create \`{skill}/schemas/output.json\` with JSON Schema
2. Add \`trust_tier: 1\` to frontmatter
3. Run \`npm run skills:tier-manifest && npm run skills:update-badges\` (in an agentic-qe checkout)

### Tier 1 -> Tier 2 (Add Validator)
1. Create \`{skill}/scripts/validate-config.json\` (validator config)
2. Add \`trust_tier: 2\` and validation paths to frontmatter
3. Run \`npm run skills:tier-manifest && npm run skills:update-badges\` (in an agentic-qe checkout)

### Tier 2 -> Tier 3 (Add Evals)
1. Create \`{skill}/evals/{skill}.yaml\` with test cases
2. Add \`trust_tier: 3\` and eval_path to frontmatter
3. Run \`npm run skills:tier-manifest && npm run skills:update-badges\` (in an agentic-qe checkout)

---

## CI Integration

Add this to your GitHub Actions workflow:

\`\`\`yaml
- name: Validate Skill Manifest
  run: npm run skills:tier-manifest:check && npx tsx scripts/update-skill-manifest.ts --check

- name: Check Tier 3 Skills Pass
  run: |
    for skill in api-testing-patterns security-testing performance-testing; do
      node node_modules/agentic-qe/scripts/validate-skill.cjs "\$skill" --self-test
    done
\`\`\`

---

*Generated by update-skill-manifest.ts per ADR-056*
`;
}

// ============================================================================
// MAIN
// ============================================================================

function printUsage() {
  console.log(`
Update Skill Manifest - ADR-056 Trust Tier Management

Usage:
  npx tsx scripts/update-skill-manifest.ts [options]

Options:
  --skill <name>      Only process a specific skill
  --generate-badges   Generate TRUST-TIERS.md badges file
  --check             Exit 1 if TRUST-TIERS.md differs from SKILL.md frontmatter
  --dry-run           Print manifest without writing files
  --verbose           Enable verbose output
  --help              Show this help message

Examples:
  npx tsx scripts/update-skill-manifest.ts
  npx tsx scripts/update-skill-manifest.ts --skill security-testing
  npx tsx scripts/update-skill-manifest.ts --generate-badges
  npx tsx scripts/update-skill-manifest.ts --dry-run --verbose
`);
}

function main() {
  const args = process.argv.slice(2);

  // Parse arguments
  let filterSkill: string | undefined;
  let generateBadgesFlag = false;
  let check = false;
  let dryRun = false;
  let verbose = false;

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--skill':
        filterSkill = args[++i];
        break;
      case '--generate-badges':
        generateBadgesFlag = true;
        break;
      case '--check':
        check = true;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--verbose':
      case '-v':
        verbose = true;
        break;
      case '--help':
      case '-h':
        printUsage();
        process.exit(0);
      default:
        if (args[i].startsWith('-')) {
          console.error(`Unknown option: ${args[i]}`);
          printUsage();
          process.exit(1);
        }
    }
  }

  const projectRoot = getProjectRoot();

  if (verbose) {
    console.log(`Project root: ${projectRoot}`);
    console.log(`Skills directory: ${join(projectRoot, SKILLS_DIR)}`);
    if (filterSkill) console.log(`Filtering to skill: ${filterSkill}`);
  }

  // Build manifest
  console.log('Scanning skills...');
  const manifest = buildManifest(projectRoot, filterSkill);

  if (check) {
    if (filterSkill) {
      console.error('--check cannot be combined with --skill');
      process.exit(1);
    }
    let stale = 0;
    for (const tree of BADGE_TREES) {
      const rel = join(tree, TRUST_TIERS_FILE);
      const abs = join(projectRoot, rel);
      const current = existsSync(abs) ? readFileSync(abs, 'utf-8') : '';
      if (current !== generateBadges(buildManifest(projectRoot, undefined, tree))) {
        console.error(`STALE: ${rel} does not match SKILL.md frontmatter. Run: npm run skills:update-badges`);
        stale++;
      } else console.log(`OK: ${rel} matches SKILL.md frontmatter`);
    }
    if (stale > 0) process.exit(1);
    return;
  }

  // Print summary
  console.log('\n=== Trust Tier Summary ===');
  console.log(`Total skills: ${manifest.summary.total}`);
  console.log(`  Tier 3 (Verified):   ${manifest.summary.tier3}`);
  console.log(`  Tier 2 (Validated):  ${manifest.summary.tier2}`);
  console.log(`  Tier 1 (Structured): ${manifest.summary.tier1}`);
  console.log(`  Tier 0 (Advisory):   ${manifest.summary.tier0}`);
  console.log('\n=== Validation Status ===');
  console.log(`  Passing: ${manifest.validationStatus.passing}`);
  console.log(`  Failing: ${manifest.validationStatus.failing}`);
  console.log(`  Unknown: ${manifest.validationStatus.unknown}`);
  console.log(`  Skipped: ${manifest.validationStatus.skipped}`);

  if (verbose) {
    console.log('\n=== Skills by Trust Tier ===');
    for (let tier = 3; tier >= 0; tier--) {
      const tierSkills = manifest.skills.filter(s => s.trustTier === tier);
      if (tierSkills.length > 0) {
        console.log(`\nTier ${tier} (${TRUST_TIER_DESCRIPTIONS[tier]}):`);
        for (const skill of tierSkills) {
          console.log(`  - ${skill.name} [${skill.validation.status}]`);
        }
      }
    }
  }

  // Write manifest
  if (!dryRun) {
    // trust-tier-manifest.json is written by scripts/generate-trust-tier-manifest.cjs
    // (#1544); this script reads the same frontmatter but only writes the badges.
    console.log('\ntrust-tier-manifest.json is not written here; run: npm run skills:tier-manifest');

    // Generate badges if requested
    if (generateBadgesFlag) {
      if (filterSkill) {
        console.error('--generate-badges cannot be combined with --skill (it would drop the other skills)');
        process.exit(1);
      }
      for (const tree of BADGE_TREES) {
        if (!existsSync(join(projectRoot, tree))) continue;
        const badgesPath = join(projectRoot, tree, TRUST_TIERS_FILE);
        writeFileSync(badgesPath, generateBadges(buildManifest(projectRoot, undefined, tree)));
        console.log(`Written: ${badgesPath}`);
      }
    }
  } else {
    console.log('\n[DRY RUN] Would write:');
    if (generateBadgesFlag) {
      for (const tree of BADGE_TREES) console.log(`  - ${join(projectRoot, tree, TRUST_TIERS_FILE)}`);
    }

    if (verbose) {
      console.log('\n=== Manifest Preview ===');
      console.log(JSON.stringify(manifest, null, 2));
    }
  }

  console.log('\nDone.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
