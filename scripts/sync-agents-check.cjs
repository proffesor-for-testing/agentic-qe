#!/usr/bin/env node

/**
 * Check whether the v3 QE agents in the assets directory are in sync with the
 * source files in the repo (cross-platform replacement for the bash sync:agents:check script).
 *
 * Source: <repo>/.claude/agents/v3/qe-*.md (and subagents/qe-*.md)
 * Copy:   <repo>/assets/agents/v3/qe-*.md  (and subagents/qe-*.md)
 *
 * Exits 1 when any source agent is missing from, or differs from, its asset copy.
 *
 * Uses CommonJS for maximum Node.js compatibility across Windows, Mac, and Linux.
 */

const fs = require('fs');
const path = require('path');

// scripts/ lives directly under the repo root.
const REPO_ROOT = path.dirname(__dirname);

/**
 * Compare two files by reading their contents. Returns true if they are identical.
 * Returns false if either file does not exist or contents differ.
 */
function filesMatch(fileA, fileB) {
  try {
    const contentsA = fs.readFileSync(fileA);
    const contentsB = fs.readFileSync(fileB);
    return contentsA.equals(contentsB);
  } catch {
    return false;
  }
}

function listQeAgents(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(function (f) {
    return f.startsWith('qe-') && f.endsWith('.md') && fs.statSync(path.join(dir, f)).isFile();
  });
}

/**
 * Compare the qe-*.md agents under `<repoRoot>/.claude/agents/v3` against
 * `<repoRoot>/assets/agents/v3`.
 *
 * @param {string} repoRoot - repository root to check
 * @returns {{ checked: number, outOfSync: string[], error?: string }}
 */
function checkAgentsSync(repoRoot) {
  const sourceAgentsDir = path.join(repoRoot, '.claude', 'agents', 'v3');
  const destAgentsDir = path.join(repoRoot, 'assets', 'agents', 'v3');

  if (!fs.existsSync(sourceAgentsDir)) {
    return { checked: 0, outOfSync: [], error: 'source agents directory not found: ' + sourceAgentsDir };
  }

  const outOfSync = [];
  let checked = 0;

  for (const sub of ['', 'subagents']) {
    const srcDir = path.join(sourceAgentsDir, sub);
    const destDir = path.join(destAgentsDir, sub);
    for (const file of listQeAgents(srcDir)) {
      checked++;
      if (!filesMatch(path.join(srcDir, file), path.join(destDir, file))) {
        outOfSync.push(sub ? sub + '/' + file : file);
      }
    }
  }

  return { checked: checked, outOfSync: outOfSync };
}

function main() {
  const repoRoot = process.argv[2] ? path.resolve(process.argv[2]) : REPO_ROOT;
  console.log('Checking v3 QE agents sync status (' + repoRoot + '):');

  const result = checkAgentsSync(repoRoot);
  if (result.error) {
    console.error('  Error: ' + result.error);
    process.exit(1);
  }
  if (result.checked === 0) {
    console.error('  Error: no qe-*.md source agents found; nothing was compared');
    process.exit(1);
  }

  for (const file of result.outOfSync) {
    console.log('  Out of sync: ' + file);
  }

  if (result.outOfSync.length > 0) {
    console.log(
      result.outOfSync.length + ' of ' + result.checked +
        ' file(s) out of sync. Run "npm run sync:agents" to update.'
    );
    process.exit(1);
  }

  console.log('All ' + result.checked + ' agent file(s) in sync');
}

if (require.main === module) {
  main();
}

module.exports = { checkAgentsSync, REPO_ROOT };
