#!/usr/bin/env node
/**
 * advisor-call.cjs — Helper script for agent advisor protocol (ADR-092)
 *
 * Agents call this instead of invoking `aqe llm advise` directly.
 * This script:
 *   1. Reads .agentic-qe/config.yaml for advisor settings
 *   2. Detects available API keys in environment
 *   3. Applies security-agent provider restrictions automatically
 *   4. Picks the best available provider/model
 *   5. Calls `aqe llm advise` with the resolved settings
 *
 * Usage from agent definitions (`aqe init` installs it to .claude/helpers/v3/;
 * the agentic-qe-fleet Claude Code plugin ships it as helpers/advisor-call.cjs):
 *   node .claude/helpers/v3/advisor-call.cjs \
 *     --agent <agent-name> \
 *     --task "<task description>" \
 *     --context "<what the executor has found so far>"
 *
 * When `aqe` is not on PATH (e.g. a plugin-only install), it runs the
 * agentic-qe package through npx. Never `npx aqe`: that name resolves to an
 * unrelated npm package, not agentic-qe (#1506).
 *
 * On Windows it always runs npx through npm's npx-cli.js next to this node
 * binary, never a .cmd shim (#1528). So it ignores a global `aqe` and a
 * separately upgraded global npm there.
 *
 * npx never runs from the user's project (#1534): npm would apply the
 * project's .npmrc (script-shell, registry, cache) and could run a local
 * node_modules/agentic-qe. It runs from a fresh directory under a per-user
 * parent no other user can write (#1541), without the npm_config_* variables
 * npm exports to its children, and gets the project as AQE_PROJECT_ROOT,
 * resolved as the CLI would from this cwd. On POSIX it also runs npm's
 * npx-cli.js installed with this node rather than `npx` from PATH, and drops
 * node_modules/.bin from the child's PATH, so a project's committed npx or
 * node never runs (#1541).
 *
 * Exits 0 with JSON on success. On failure it prints error JSON whose `source`
 * says who failed:
 *   - "advisor-call": this helper. Exit 1 (bad arguments), 4 (no provider),
 *     6 (security agent without an allowed provider), 7 (Windows: npm's
 *     npx-cli.js not found next to node), 8 (no private working directory
 *     for npx could be created), 124 (agentic-qe did not finish within
 *     the timeout and was killed; `timed_out: true`), 125 (agentic-qe was
 *     killed by a signal; `signal`).
 *   - "aqe-cli": agentic-qe ran and failed; exit_code is its own exit status.
 * The timeout is 60s, or AQE_ADVISOR_TIMEOUT_MS milliseconds when set (at most 24h).
 * The older usage/provider errors (exit 1, 4, 6) predate `source` and omit it.
 */

'use strict';

const { execFileSync } = require('child_process');
const {
  readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, realpathSync, statSync, lstatSync, chmodSync, symlinkSync, readdirSync,
} = require('fs');
const { join, dirname, resolve, parse, relative, isAbsolute, delimiter } = require('path');
const { tmpdir, homedir } = require('os');

// ============================================================================
// Parse arguments
// ============================================================================

const args = process.argv.slice(2);
function getArg(name) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

const agentName = getArg('agent') || 'unknown';
const taskDescription = getArg('task') || '';
const context = getArg('context') || '';
const userMessage = getArg('message') || taskDescription;

if (!taskDescription && !userMessage) {
  console.error(JSON.stringify({
    error: 'Usage: advisor-call.cjs --agent <name> --task "<description>" [--context "<findings>"] [--message "<user request>"]',
    exit_code: 1,
  }));
  process.exit(1);
}

// ============================================================================
// Detect available providers from environment
// ============================================================================

const availableProviders = [];

if (process.env.OPENROUTER_API_KEY) {
  availableProviders.push({
    name: 'openrouter',
    model: 'anthropic/claude-opus-5.5',
    securityAllowed: false, // third-party proxy
  });
}

if (process.env.ANTHROPIC_API_KEY) {
  availableProviders.push({
    name: 'claude',
    model: 'claude-opus-5-5',
    securityAllowed: true,
  });
}

if (process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL) {
  availableProviders.push({
    name: 'ollama',
    model: process.env.OLLAMA_ADVISOR_MODEL || 'qwen3-coder:30b',
    securityAllowed: true, // self-hosted
  });
}

if (availableProviders.length === 0) {
  console.error(JSON.stringify({
    error: 'No advisor provider available. Set one of: OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OLLAMA_HOST',
    exit_code: 4,
  }));
  process.exit(4);
}

// ============================================================================
// Read project config for advisor overrides
// ============================================================================

let advisorConfig = {};
const configPaths = [
  join(process.cwd(), '.agentic-qe', 'config.yaml'),
  join(process.cwd(), '.agentic-qe', 'config.json'),
];

for (const cfgPath of configPaths) {
  try {
    if (!existsSync(cfgPath)) continue;
    const raw = readFileSync(cfgPath, 'utf-8');

    if (cfgPath.endsWith('.yaml') || cfgPath.endsWith('.yml')) {
      // Simple YAML parse for advisor section (no dependency required)
      const advisorMatch = raw.match(/^advisor:\s*\n((?:  .+\n)*)/m);
      if (advisorMatch) {
        const lines = advisorMatch[1].split('\n').filter(Boolean);
        for (const line of lines) {
          const kv = line.match(/^\s+(\w+):\s*"?([^"#\n]+)"?/);
          if (kv) advisorConfig[kv[1].trim()] = kv[2].trim();
        }
      }
    } else {
      const json = JSON.parse(raw);
      if (json.advisor) advisorConfig = json.advisor;
    }
    break;
  } catch {
    // config not available — use defaults
  }
}

// ============================================================================
// Select provider based on agent domain + security constraints
// ============================================================================

const isSecurityAgent = /^qe-security|^qe-pentest/.test(agentName);

let selectedProvider;

// Config override takes priority
if (advisorConfig.provider) {
  selectedProvider = availableProviders.find(p => p.name === advisorConfig.provider);
}

// Security agents: filter to allowed providers only
if (!selectedProvider && isSecurityAgent) {
  selectedProvider = availableProviders.find(p => p.securityAllowed);
  if (!selectedProvider) {
    console.error(JSON.stringify({
      error: `Security agent "${agentName}" requires direct Anthropic (ANTHROPIC_API_KEY) or self-hosted Ollama. OpenRouter is not allowed for security agents.`,
      exit_code: 6,
    }));
    process.exit(6);
  }
}

// Default: first available provider (preference: openrouter > claude > ollama)
if (!selectedProvider) {
  selectedProvider = availableProviders[0];
}

// Config model override
const model = advisorConfig.model || selectedProvider.model;
const maxUses = advisorConfig.maxUses || '3';
const redactMode = advisorConfig.redact || 'strict';

// M2 fix: resolve domain-specific advisor prompt from agent name
const DOMAIN_PROMPTS = {
  'test-generation': 'You are the advisor for a test-generation executor. Respond in under 100 words, enumerated steps. Name concrete classes, methods, dependencies. Focus on: what to mock, priority coverage methods, edge cases the executor will miss, test structure.',
  'security-compliance': 'You are the advisor for a security executor. Respond in under 100 words, enumerated steps. Name concrete attack vectors, CWE IDs, code locations. Focus on: input validation gaps, auth/authz issues, data exposure, dependency CVEs. Prioritize by exploitability.',
  'coverage-analysis': 'You are the advisor for a coverage analysis executor. Respond in under 100 words, enumerated steps. Name concrete uncovered files, functions, branches. Focus on: highest business risk gaps, missed branch types, quick wins.',
  'cross-domain': 'You are the advisor for a fleet commander. Respond in under 100 words, enumerated steps. Focus on: which domains need attention, agent delegation, coordination risks, missing subtasks.',
};

const AGENT_DOMAIN_MAP = {
  'qe-test-architect': 'test-generation',
  'qe-test-generator': 'test-generation',
  'qe-coverage-specialist': 'coverage-analysis',
  'qe-coverage-analyzer': 'coverage-analysis',
  'qe-security-auditor': 'security-compliance',
  'qe-security-scanner': 'security-compliance',
  'qe-pentest-validator': 'security-compliance',
  'qe-fleet-commander': 'cross-domain',
  'qe-queen-coordinator': 'cross-domain',
  'qe-risk-assessor': 'cross-domain',
  'qe-root-cause-analyzer': 'cross-domain',
};

const agentDomain = AGENT_DOMAIN_MAP[agentName];
const domainPrompt = agentDomain ? DOMAIN_PROMPTS[agentDomain] : null;

// ============================================================================
// Write transcript and call aqe llm advise
// ============================================================================

const transcriptDir = join(tmpdir(), 'aqe-advisor');
mkdirSync(transcriptDir, { recursive: true });
const transcriptPath = join(transcriptDir, `transcript-${Date.now()}.json`);

const transcript = {
  taskDescription,
  messages: [
    { role: 'user', content: userMessage },
    ...(context ? [{ role: 'assistant', content: context }] : []),
  ],
};

writeFileSync(transcriptPath, JSON.stringify(transcript));

// Agent and model become CLI arguments, which on Windows npx passes through
// cmd.exe; its escaping does not cover CR/LF (#1528). Same rule as the MCP
// advisor_consult tool.
const ADVISOR_ID = /^[A-Za-z0-9._:/@-]{1,128}$/;
for (const [field, value] of [['agent', agentName], ['model', model]]) {
  if (!ADVISOR_ID.test(String(value))) {
    try { require('fs').unlinkSync(transcriptPath); } catch {}
    console.error(JSON.stringify({
      error: `advisor-call: ${field} must match ${ADVISOR_ID.source}`,
      exit_code: 1,
      source: 'advisor-call',
    }));
    process.exit(1);
  }
}

// Find aqe binary. When aqe is not on PATH, run the agentic-qe package through
// npx. The package name must be explicit: `npx aqe` would fetch an unrelated
// package named "aqe". It goes in --package: given only a command, npx first
// looks for node_modules/.bin/<command> in its cwd and every parent up to /,
// so a file any local user can plant at /tmp/node_modules/.bin/agentic-qe
// would run instead of the package (#1541).
const NPX_ARGS = ['-y', '--allow-scripts=better-sqlite3,hnswlib-node', '--package=agentic-qe', 'agentic-qe', 'llm', 'advise'];
const isWin = process.platform === 'win32';
let aqeBin = 'aqe';
let cliArgs = ['llm', 'advise'];
if (isWin) {
  // Windows (#1528): `which` does not exist, and `aqe`/`npx` are .cmd shims that
  // execFileSync refuses to start without a shell (CVE-2024-27980). Run npm's
  // npx-cli.js with this node instead; no shell of our own. (npx still starts
  // the package bin through cmd.exe, hence the argument check above and
  // NoDefaultCurrentDirectoryInExePath below.)
  const npxCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  if (!existsSync(npxCli)) {
    try { require('fs').unlinkSync(transcriptPath); } catch {}
    console.error(JSON.stringify({
      error: `Cannot run agentic-qe on Windows: npm's npx-cli.js was not found next to ${process.execPath}. Reinstall Node.js with npm included.`,
      exit_code: 7,
      source: 'advisor-call',
    }));
    process.exit(7);
  }
  aqeBin = process.execPath;
  cliArgs = [npxCli, ...NPX_ARGS];
} else {
  try {
    execFileSync('which', ['aqe'], { encoding: 'utf-8' });
  } catch {
    // #1541: npm's npx-cli.js installed with this node, not `npx` from PATH,
    // where a project's node_modules/.bin comes first when npm started us.
    const npxCli = join(dirname(dirname(process.execPath)), 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    aqeBin = existsSync(npxCli) ? process.execPath : 'npx';
    cliArgs = existsSync(npxCli) ? [npxCli, ...NPX_ARGS] : [...NPX_ARGS];
  }
}

// #1534: a global `aqe` runs no npm and keeps this cwd. npx runs from a fresh
// directory under the temp dir; its node_modules makes it npm's local prefix,
// so npm looks for no project config above it either.
let childCwd;
let childEnv = process.env;
let neutralDir = null;
function removeNeutralDir() {
  if (neutralDir) {
    try { rmSync(neutralDir, { recursive: true, force: true }); } catch {}
    neutralDir = null;
  }
}

// The project root the CLI's findProjectRoot would pick from `start`
// (src/kernel/project-root.ts, with the #1006 shared-dir rules of
// src/kernel/shared-dirs.ts): its cwd is now the neutral dir, so it gets the
// answer as AQE_PROJECT_ROOT, which every published version accepts.
const POSIX_SYSTEM_DIRS = [
  '/', '/tmp', '/var/tmp', '/usr/tmp', '/dev/shm', '/run/shm',
  '/private', '/private/tmp', '/private/var', '/private/var/tmp',
  '/var', '/usr', '/etc', '/opt', '/srv', '/mnt', '/media', '/run',
  '/home', '/Users', '/Volumes',
];
function canon(p) {
  let out = resolve(p);
  try { out = resolve(realpathSync.native(out)); } catch {}
  while (out.length > parse(out).root.length && /[\\/]$/.test(out)) out = out.slice(0, -1);
  return isWin ? out.toLowerCase() : out;
}
const tmpCanon = (() => { try { return canon(tmpdir()); } catch { return null; } })();
const systemCanon = isWin ? [] : POSIX_SYSTEM_DIRS.map(canon);
function isHardStopDir(dir) {
  const target = canon(dir);
  if (target === tmpCanon) return true;
  if (isWin) return target === parse(target).root.toLowerCase();
  return POSIX_SYSTEM_DIRS.includes(resolve(dir)) || systemCanon.includes(target);
}
function isStickyWorldWritable(dir) {
  try { return !isWin && (statSync(dir).mode & 0o1002) === 0o1002; } catch { return false; }
}
const HOME = (() => { try { return homedir(); } catch { return ''; } })();
// Per-user cache base (userScratchBase in src/kernel/shared-dirs.ts).
function cacheBase() {
  const xdg = process.env.XDG_CACHE_HOME;
  return isWin ? (process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local'))
    : process.platform === 'darwin' ? join(HOME, 'Library', 'Caches')
      : (xdg && isAbsolute(xdg) ? xdg : join(HOME, '.cache'));
}
// Private per-user root standing in for a shared dir with no marker (ensureScratchRoot).
function scratchRootFor(dir) {
  const key = require('crypto').createHash('sha256').update(canon(dir)).digest('hex').slice(0, 16);
  const preferred = join(cacheBase(), 'agentic-qe', 'scratch', key);
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const fallbackBase = join(tmpdir(), `agentic-qe-scratch-${uid}`);
  for (const target of [preferred, join(fallbackBase, key)]) {
    try {
      for (const d of target === preferred ? [target] : [fallbackBase, target]) {
        mkdirSync(d, { recursive: true, mode: 0o700 });
        if (!isWin) chmodSync(d, 0o700);
      }
      const origin = join(target, 'SCRATCH_ROOT_FOR');
      try { if (!existsSync(origin)) writeFileSync(origin, `${resolve(dir)}\n`, { mode: 0o600 }); } catch {}
      return target;
    } catch {}
  }
  return preferred;
}
function projectRootFor(start) {
  if (process.env.AQE_PROJECT_ROOT) return resolve(process.env.AQE_PROJECT_ROOT);
  const dir = resolve(start);
  let home = null;
  try { home = resolve(homedir()); } catch {}
  let nearestAqe = null, lowestGit = null, topPackageJson = null;
  for (let d = dir; d !== parse(dir).root; d = dirname(d)) {
    if (isHardStopDir(d)) break;
    const hasGit = existsSync(join(d, '.git'));
    const strayStore = !hasGit && isStickyWorldWritable(d);
    const rel = relative(join(d, '.agentic-qe'), dir);
    const homeStoreAbove = d === home && d !== dir && !(rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)));
    if (!lowestGit && !nearestAqe && !homeStoreAbove && !strayStore && existsSync(join(d, '.agentic-qe'))) nearestAqe = d;
    if (hasGit && !lowestGit) lowestGit = d;
    if (existsSync(join(d, 'package.json'))) topPackageJson = d;
  }
  const found = nearestAqe || lowestGit || topPackageJson;
  if (found) return found;
  if (!isHardStopDir(dir) && !isStickyWorldWritable(dir)) return dir;
  const scratch = scratchRootFor(dir);
  console.error(`[AQE] No project marker found and "${dir}" is a shared temp/system directory; `
    + `using the private scratch root "${scratch}" instead of creating a shared .agentic-qe store there. `
    + 'Set AQE_PROJECT_ROOT to choose a root.');
  return scratch;
}

// #1541 (src/shared/npx-neutral-dir.ts): npx puts node_modules/.bin of its cwd
// and of EVERY parent on the bin's PATH and starts the bin with `sh` from it
// (and whatever that starts by name: claude, codex, git...), so a cwd under a
// shared /tmp would run a planted /tmp/node_modules/.bin/sh. The neutral dir
// goes under a per-user parent that, checked on its existing part before any
// mkdir and again after: no other user can write (POSIX), and holds no
// node_modules/.bin in it or any parent (all platforms; on Windows anyone can
// create C:\node_modules). The dir also gets a `node` (node.cmd) running this node.
function foreignWritableAncestor(dir) {
  for (let d = dir; ; d = dirname(d)) {
    let st;
    try { st = statSync(d); } catch { return d; }
    if ((st.uid !== process.getuid() && st.uid !== 0) || (st.mode & 0o002)
      || ((st.mode & 0o020) && st.gid !== process.getgid())) return d;
    if (dirname(d) === d) return undefined;
  }
}
function nodeModulesBinAbove(dir) {
  for (let d = dir; ; d = dirname(d)) {
    const bin = join(d, 'node_modules', '.bin');
    try { lstatSync(bin); return bin; } catch {}
    if (dirname(d) === d) return undefined;
  }
}
function npxParentProblem(dir) {
  let existing = dir;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  let real;
  try { real = realpathSync(existing); } catch (err) { return `${existing}: ${err.message}`; }
  const foreign = isWin ? undefined : foreignWritableAncestor(real);
  if (foreign) return `${foreign} is writable by other users`;
  const bin = nodeModulesBinAbove(real);
  return bin ? `${bin} exists, and npx would put it on the PATH` : undefined;
}
function ensureNpxParent() {
  const candidates = isWin ? [join(cacheBase(), 'agentic-qe', 'npx')] : [...new Set([
    join(cacheBase(), 'agentic-qe', 'npx'), join(process.env.XDG_CACHE_HOME || '.', 'agentic-qe', 'npx'),
    ...(HOME ? [join(HOME, '.cache', 'agentic-qe', 'npx')] : []),
    ...(isAbsolute(process.env.XDG_RUNTIME_DIR || '') ? [join(process.env.XDG_RUNTIME_DIR, 'agentic-qe-npx')] : []),
    join(tmpdir(), 'agentic-qe-npx'), // per-user on macOS; a shared /tmp fails the checks
  ])].filter((c) => isAbsolute(c));
  const problems = [];
  for (const candidate of candidates) {
    try {
      const before = npxParentProblem(candidate);
      if (before) { problems.push(`${candidate}: ${before}`); continue; }
      mkdirSync(candidate, { recursive: true, mode: 0o700 });
      if (!isWin) chmodSync(candidate, 0o700);
      const real = realpathSync(candidate);
      const after = npxParentProblem(real);
      if (!after) return real;
      problems.push(`${candidate}: ${after}`);
    } catch (err) { problems.push(`${candidate}: ${err.message}`); }
  }
  // On Windows this helper always uses npx, so a node_modules/.bin at the drive
  // root turns it off for every user: the intended trade for not running it.
  const remedy = isWin
    ? 'Set LOCALAPPDATA to a directory with no node_modules/.bin in it or any parent, or remove the node_modules/.bin '
      + 'named below. Installing agentic-qe helps the MCP server but not advisor-call.cjs, which always uses npx on Windows.'
    : 'Set XDG_CACHE_HOME to a directory only you can write, with no node_modules/.bin in it or any parent, '
      + 'or install agentic-qe.';
  throw new Error(`Cannot run agentic-qe through npx: no private directory to run it from. ${remedy} `
    + `Rejected: ${problems.join('; ') || 'no candidate (no home directory)'}`);
}

// A first npx run installs agentic-qe, which can take longer than the default.
// Capped at 24h, so the deadline in the neutral dir's name stays a plain integer.
const TIMEOUT_MS = Number(process.env.AQE_ADVISOR_TIMEOUT_MS) > 0
  ? Math.min(Number(process.env.AQE_ADVISOR_TIMEOUT_MS), 24 * 3600e3) : 60000;

if (aqeBin !== 'aqe') {
  try {
    const parent = ensureNpxParent();
    // Each dir is named aqe-npx-<deadline ms>-XXXXXX: once its deadline (the
    // run's timeout plus 5 min, at least 1h) has passed, a later run removes it.
    for (const name of readdirSync(parent)) {
      if (!name.startsWith('aqe-npx-')) continue;
      const old = join(parent, name);
      try {
        const deadline = /^aqe-npx-(\d+)-/.exec(name);
        if (deadline ? Date.now() > Number(deadline[1]) : Date.now() - lstatSync(old).mtimeMs > 3600e3) rmSync(old, { recursive: true, force: true });
      } catch {}
    }
    neutralDir = mkdtempSync(join(parent, `aqe-npx-${Date.now() + Math.max(3600e3, TIMEOUT_MS + 300e3)}-`));
    const bin = join(neutralDir, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    if (!isWin) symlinkSync(process.execPath, join(bin, 'node'));
    else if (/["%!^\u0000-\u001f\u007f]/.test(process.execPath)) throw new Error(`cannot write node.cmd for ${process.execPath}`);
    else writeFileSync(join(bin, 'node.cmd'), `@"${process.execPath}" %*\r\n`);
  } catch (err) {
    removeNeutralDir();
    try { require('fs').unlinkSync(transcriptPath); } catch {}
    console.error(JSON.stringify({
      error: err.message,
      exit_code: 8,
      source: 'advisor-call',
    }));
    process.exit(8);
  }
  childCwd = neutralDir;
  // npm exports its merged config, the project's .npmrc included, to every
  // child as npm_config_* (any case but the NPM_CONFIG_* a user sets, which
  // stays). PATH loses node_modules/.bin entries (#1541): npm puts the
  // project's there, and a committed `npx` or `node` would answer.
  childEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^npm_config_/i.test(key) && !key.startsWith('NPM_CONFIG_')) continue;
    childEnv[key] = /^path$/i.test(key) ? value.split(delimiter)
      .filter((e) => !/(^|[\\/])node_modules[\\/]\.bin[\\/]?$/i.test(e.trim().replace(/^"(.*)"$/, '$1'))).join(delimiter) : value;
  }
  const projectRoot = projectRootFor(process.cwd());
  if (projectRoot) childEnv.AQE_PROJECT_ROOT = projectRoot;
  if (childEnv.AQE_CONFIG_ROOT) childEnv.AQE_CONFIG_ROOT = resolve(childEnv.AQE_CONFIG_ROOT);
}

cliArgs.push(
  '--transcript', transcriptPath,
  '--agent', agentName,
  '--provider', selectedProvider.name,
  '--model', model,
  '--redact', redactMode,
  '--json',
);

// M2 fix: pass domain-specific prompt if resolved
if (domainPrompt) {
  cliArgs.push('--advisor-prompt', domainPrompt);
}

try {
  const result = execFileSync(aqeBin, cliArgs, {
    encoding: 'utf-8',
    timeout: TIMEOUT_MS,
    cwd: childCwd,
    // Windows: cmd.exe (which npx uses for the package bin) must not run a
    // same-named file from the current directory before PATH.
    env: process.platform === 'win32' ? { ...childEnv, NoDefaultCurrentDirectoryInExePath: '1' } : childEnv,
  });
  removeNeutralDir();

  // Forward the JSON result, filtering out non-JSON lines (e.g., UnifiedMemory init)
  const lines = result.split('\n');
  let inJson = false;
  let jsonDepth = 0;
  const jsonLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inJson && trimmed.startsWith('{')) {
      inJson = true;
    }
    if (inJson) {
      jsonLines.push(line);
      jsonDepth += (trimmed.match(/{/g) || []).length;
      jsonDepth -= (trimmed.match(/}/g) || []).length;
      if (jsonDepth <= 0) break;
    }
  }

  if (jsonLines.length > 0) {
    console.log(jsonLines.join('\n'));
  }

  // Clean up transcript
  try { require('fs').unlinkSync(transcriptPath); } catch {}

  process.exit(0);
} catch (err) {
  removeNeutralDir();
  // A timeout or a signal leaves no exit status: report that, not a made-up 1.
  const timedOut = err.code === 'ETIMEDOUT';
  const killed = !timedOut && (err.status === null || err.status === undefined) && Boolean(err.signal);
  const exitCode = timedOut ? 124 : killed ? 125 : (err.status || 1);
  const stderr = err.stderr || err.message || 'Unknown error';
  let error = String(stderr).slice(0, 500);
  if (timedOut) error = `agentic-qe did not finish within ${TIMEOUT_MS}ms and was killed (${err.signal || 'SIGTERM'})`;
  if (killed) error = `agentic-qe was killed by ${err.signal} before it finished`;

  console.error(JSON.stringify({
    error,
    exit_code: exitCode,
    source: timedOut || killed ? 'advisor-call' : 'aqe-cli',
    ...(timedOut ? { timed_out: true } : {}),
    ...(killed ? { signal: err.signal } : {}),
    provider: selectedProvider.name,
    model,
    agent: agentName,
  }));

  // Clean up
  try { require('fs').unlinkSync(transcriptPath); } catch {}

  process.exit(exitCode);
}
