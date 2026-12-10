#!/usr/bin/env node

/**
 * Cross-platform Tier 3 skill validation runner
 *
 * Runs validate-skill.cjs --self-test for each tier 3 skill.
 * Fully cross-platform — no bash/shell dependency.
 *
 * The tier 3 list comes from .claude/skills/trust-tier-manifest.json, which is
 * generated from SKILL.md frontmatter by scripts/generate-trust-tier-manifest.cjs
 * (#1544). A stale manifest fails the run instead of silently validating the
 * wrong set of skills.
 *
 * Uses CommonJS for maximum Node.js compatibility.
 */

const { execSync } = require('child_process');
const { existsSync, readFileSync } = require('fs');
const { join } = require('path');
const {
  buildManifest,
  serialize,
  readTier3Skills,
  MANIFEST_FILE,
} = require('./generate-trust-tier-manifest.cjs');

const RESET = '\x1b[0m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';

const projectRoot = join(__dirname, '..');
const skillsDir = join(projectRoot, '.claude', 'skills');
const manifestPath = join(skillsDir, MANIFEST_FILE);
const validatorScript = join(__dirname, 'validate-skill.cjs');

if (!existsSync(manifestPath) || readFileSync(manifestPath, 'utf8') !== serialize(buildManifest(skillsDir))) {
  console.log(`${RED}[tier3]${RESET} ${manifestPath} is missing or does not match SKILL.md frontmatter.`);
  console.log(`${RED}[tier3]${RESET} Run "npm run skills:tier-manifest" and commit the result.`);
  process.exit(1);
}

const TIER3_SKILLS = readTier3Skills(skillsDir);
if (TIER3_SKILLS.length === 0) {
  console.log(`${RED}[tier3]${RESET} No tier 3 skills in ${manifestPath}; nothing would be validated`);
  process.exit(1);
}
console.log(`${CYAN}[tier3]${RESET} ${TIER3_SKILLS.length} tier 3 skill(s) from ${MANIFEST_FILE}`);

let failures = 0;

for (const skill of TIER3_SKILLS) {
  const configPath = join(projectRoot, '.claude', 'skills', skill, 'scripts', 'validate-config.json');

  if (!existsSync(configPath)) {
    // Tier 3 requires a validator (same rule as .github/workflows/skill-validation.yml).
    console.log(`${RED}[tier3]${RESET} ${skill}: FAIL — validate-config.json not found`);
    failures++;
    continue;
  }

  console.log(`${CYAN}[tier3]${RESET} Validating: ${skill}`);

  try {
    execSync(`node "${validatorScript}" ${skill} --self-test`, {
      cwd: projectRoot,
      stdio: 'inherit',
      timeout: 60000,
    });
    console.log(`${GREEN}[tier3]${RESET} ${skill}: PASS`);
  } catch (err) {
    console.log(`${RED}[tier3]${RESET} ${skill}: FAIL`);
    failures++;
  }
}

if (failures > 0) {
  console.log(`\n${RED}[tier3]${RESET} ${failures} skill(s) failed validation`);
  process.exit(1);
} else {
  console.log(`\n${GREEN}[tier3]${RESET} All ${TIER3_SKILLS.length} tier 3 skills validated`);
}
