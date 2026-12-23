#!/usr/bin/env node

/**
 * Generate trust-tier-manifest.json from SKILL.md frontmatter (#1544, eval plan A0).
 *
 * The SKILL.md `trust_tier` frontmatter field is the single source of truth
 * (missing = 0, matching .github/workflows/skill-validation.yml and
 * scripts/validate-skill-frontmatter.cjs). The manifest is a derived index;
 * never hand-edit it.
 *
 * Only AQE skills are included. Claude Flow platform skills (v3-*, flow-nexus-*,
 * agentdb-*, reasoningbank-*, swarm-*) are excluded.
 *
 * Validation status is NOT inferred: it comes from frontmatter
 * `validation.validation_status` when present, else "unknown" (tier >= 1) or
 * "skipped" (tier 0). A generator must not claim a skill is "passing".
 *
 * Usage:
 *   node scripts/generate-trust-tier-manifest.cjs            # write both manifests
 *   node scripts/generate-trust-tier-manifest.cjs --check    # exit 1 if either is stale
 *   node scripts/generate-trust-tier-manifest.cjs --skills-dir <dir> [--check]
 *
 * Uses CommonJS for maximum Node.js compatibility.
 */

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const REPO_ROOT = path.dirname(__dirname);
const DEFAULT_SKILLS_DIRS = ['.claude/skills', 'assets/skills'];
const MANIFEST_FILE = 'trust-tier-manifest.json';
const PLATFORM_SKILL_PREFIXES = ['v3-', 'flow-nexus-', 'agentdb-', 'reasoningbank-', 'swarm-'];
const VALID_STATUSES = ['passing', 'failing', 'unknown', 'skipped'];

function isPlatformSkill(name) {
  return PLATFORM_SKILL_PREFIXES.some(function (p) {
    return name.startsWith(p);
  });
}

/** Parse the YAML frontmatter block of a SKILL.md. Throws on malformed YAML. */
function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const data = YAML.parse(match[1]);
  return data && typeof data === 'object' ? data : {};
}

/** Normalise the frontmatter trust_tier. Missing = 0; anything else must be 0..3. */
function readTier(fm, skillName) {
  if (fm.trust_tier === undefined || fm.trust_tier === null) return 0;
  const tier = Number(fm.trust_tier);
  if (!Number.isInteger(tier) || tier < 0 || tier > 3) {
    throw new Error(skillName + ': invalid trust_tier ' + JSON.stringify(fm.trust_tier) + ' (expected 0-3)');
  }
  return tier;
}

function stripUndefined(obj) {
  const out = {};
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
}

function buildEntry(skillName, fm) {
  const tier = readTier(fm, skillName);
  const v = fm.validation && typeof fm.validation === 'object' ? fm.validation : {};
  let status = v.validation_status;
  if (status !== undefined && !VALID_STATUSES.includes(status)) {
    throw new Error(skillName + ': invalid validation.validation_status ' + JSON.stringify(status));
  }
  if (status === undefined) status = tier === 0 ? 'skipped' : 'unknown';

  const lastUpdated = fm.last_updated || fm.last_optimized;
  return stripUndefined({
    trustTier: tier,
    category: fm.category,
    priority: fm.priority,
    validation: stripUndefined({
      status: status,
      schemaPath: v.schema_path,
      validatorPath: v.validator_path,
      evalPath: v.eval_path,
      lastValidated: v.last_validated,
      passRate: v.pass_rate,
      criticalPassRate: v.critical_pass_rate,
    }),
    file: skillName + '/SKILL.md',
    tokenEstimate: fm.tokenEstimate,
    tags: Array.isArray(fm.tags) ? fm.tags : undefined,
    lastUpdated: lastUpdated instanceof Date ? lastUpdated.toISOString().slice(0, 10) : lastUpdated,
  });
}

/**
 * Read every <skillsDir>/<skill>/SKILL.md (AQE skills only) and return
 * `{ [skill]: trustTier }` straight from frontmatter.
 */
function readFrontmatterTiers(skillsDir) {
  const tiers = {};
  for (const [name, fm] of readSkills(skillsDir)) tiers[name] = readTier(fm, name);
  return tiers;
}

function readSkills(skillsDir) {
  const out = [];
  const names = fs.readdirSync(skillsDir).sort();
  for (const name of names) {
    if (name.startsWith('.') || isPlatformSkill(name)) continue;
    const skillMd = path.join(skillsDir, name, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    let fm;
    try {
      fm = parseFrontmatter(fs.readFileSync(skillMd, 'utf8'));
    } catch (err) {
      throw new Error(name + ': cannot parse SKILL.md frontmatter: ' + err.message.split('\n')[0]);
    }
    out.push([name, fm]);
  }
  return out;
}

/** Build the manifest object for one skills directory. */
function buildManifest(skillsDir) {
  const skills = {};
  const byTier = { tier3: [], tier2: [], tier1: [], tier0: [] };
  const status = { passing: 0, failing: 0, unknown: 0, skipped: 0 };

  for (const [name, fm] of readSkills(skillsDir)) {
    const entry = buildEntry(name, fm);
    skills[name] = entry;
    byTier['tier' + entry.trustTier].push(name);
    status[entry.validation.status]++;
  }

  return {
    $schema: 'https://agentic-qe.dev/schemas/skill-manifest.json',
    version: '3.0.0',
    generator: 'scripts/generate-trust-tier-manifest.cjs',
    source: 'SKILL.md frontmatter trust_tier (missing = 0); do not edit by hand',
    trustTierPolicy: 'ADR-056',
    excludedPlatformPrefixes: PLATFORM_SKILL_PREFIXES.slice(),
    summary: {
      tier0: byTier.tier0.length,
      tier1: byTier.tier1.length,
      tier2: byTier.tier2.length,
      tier3: byTier.tier3.length,
      total: Object.keys(skills).length,
    },
    validationStatus: status,
    skillsByTier: byTier,
    skills: skills,
  };
}

function serialize(manifest) {
  return JSON.stringify(manifest, null, 2) + '\n';
}

/** Read the committed manifest and return the tier3 skill names (used by validate-tier3). */
function readTier3Skills(skillsDir) {
  const manifestPath = path.join(skillsDir, MANIFEST_FILE);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.skillsByTier || !Array.isArray(manifest.skillsByTier.tier3)) {
    throw new Error(manifestPath + ' has no skillsByTier.tier3 list; regenerate it with npm run skills:tier-manifest');
  }
  return manifest.skillsByTier.tier3.slice();
}

function parseArgs(argv) {
  const opts = { check: false, dirs: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--check') opts.check = true;
    else if (argv[i] === '--skills-dir') (opts.dirs = opts.dirs || []).push(argv[++i]);
    else if (argv[i] === '--help' || argv[i] === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + argv[i]);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node scripts/generate-trust-tier-manifest.cjs [--check] [--skills-dir <dir>]...');
    return 0;
  }
  const dirs = (opts.dirs || DEFAULT_SKILLS_DIRS).map(function (d) {
    return path.resolve(REPO_ROOT, d);
  });

  let stale = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      console.error('Skills directory not found: ' + dir);
      return 1;
    }
    const manifest = buildManifest(dir);
    const next = serialize(manifest);
    const target = path.join(dir, MANIFEST_FILE);
    const rel = path.relative(REPO_ROOT, target) || target;
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    const s = manifest.summary;
    const counts = 'tier3=' + s.tier3 + ' tier2=' + s.tier2 + ' tier1=' + s.tier1 + ' tier0=' + s.tier0 + ' total=' + s.total;

    if (opts.check) {
      if (current !== next) {
        console.error('STALE: ' + rel + ' does not match SKILL.md frontmatter (' + counts + ')');
        stale++;
      } else {
        console.log('OK: ' + rel + ' (' + counts + ')');
      }
    } else {
      fs.writeFileSync(target, next);
      console.log('Wrote ' + rel + ' (' + counts + ')');
    }
  }

  if (stale > 0) {
    console.error('Run "npm run skills:tier-manifest" to regenerate.');
    return 1;
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error('Error: ' + err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  PLATFORM_SKILL_PREFIXES,
  MANIFEST_FILE,
  buildManifest,
  serialize,
  readFrontmatterTiers,
  readTier3Skills,
  isPlatformSkill,
};
