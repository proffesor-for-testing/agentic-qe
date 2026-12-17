#!/usr/bin/env node
// run-bench.mjs — Cognitum QE cost-Pareto benchmark.
//
// Measures, per QE task, the quality-per-dollar of three POLICIES against
// api.cognitum.one, so we can answer "cheapest way to achieve the goal":
//   P1 always-cheap  — cognitum-low  (worker key)          floor cost / floor quality
//   P2 always-frontier — cognitum-high (judge key)          ceiling quality / ceiling cost
//   P3 cheap+escalate  — low, escalate to high when the cheap attempt self-reports
//                        low confidence (the "high tier only as advisor when needed"
//                        cascade). worker key does the cheap leg, judge key the escalation.
//
// The two-key split is enforced by SCOPE, not policy: high tier is only ever
// reached via the judge key (COG_QE_BENCH_JUDGE_KEY); the worker key lacks the
// completions:high scope, so a bug cannot spend frontier money on bulk work.
//
// MODES (safety, mirroring ruflo's benches):
//   (default)          synthetic --mock is implied OFF; with no --confirm and
//                      --live set, prints a COST PROJECTION and exits (no spend).
//   --mock             synthetic pipeline validation — no network, no keys, no spend.
//   --live             real api.cognitum.one calls. Without --confirm: projection only.
//   --live --confirm   REAL run. Gated by --max-cost and AQE_MAX_BUDGET_USD (the lower
//                      wins); aborts pre-flight if the projection exceeds the cap, and
//                      checks the cap again BEFORE every call (#1525). Every call
//                      has a deadline (--call-timeout, default 120000 ms, #1608).
//
// Cost is ground truth from each receipt's x_cognitum.price_usd (never estimated
// on a live run; a missing receipt stays unknown, never $0). Projections use
// conservative token estimates and assume P3 always escalates (upper bound).
// Every call is appended to a spend ledger next to the run-record
// (`<run>.ledger.jsonl`), see lib/ledger.mjs. The run-record itself is published
// atomically (lib/publish.mjs, #1632); if it cannot be published the CLI says so
// on stderr and exits 1.
import { mkdirSync, readFileSync, existsSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectTasks } from './corpus/index.mjs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { makeClient, DEFAULT_CALL_TIMEOUT_MS, MAX_CALL_TIMEOUT_MS, isValidCallTimeout } from './lib/cognitum.mjs';
import { runBench } from './lib/bench.mjs';
import { publishFile, assertPublishable } from './lib/publish.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Keys come from LOCAL CONFIG, never from code. Precedence: an already-set env
// var (your ~/.zshrc / ~/.bashrc export) always wins; a .env file (harness dir,
// then cwd) only FILLS GAPS. Zero-dependency loader. .env is gitignored — a key
// must never be committed. See README for setup.
function loadDotenv() {
  for (const p of [join(__dirname, '.env'), join(process.cwd(), '.env')]) {
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/i);
      if (!m) continue;
      const key = m[1];
      let val = m[2].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
      if (process.env[key] === undefined) process.env[key] = val; // never override the shell
    }
  }
}
loadDotenv();

// ---- args ----
const argv = process.argv.slice(2);
// Every argument is checked before anything runs (#1525 review): an unknown
// `--flag`, the `--flag=value` form (which the lookups below would silently
// ignore, e.g. leaving the default $5 cap under `--max-cost=0.6`), a value flag
// without a value, or a stray positional argument refuses to start.
const BOOL_FLAGS = new Set(['--mock', '--live', '--confirm', '--keep-completions', '--no-call-estimate']);
const VALUE_FLAGS = new Set(['--max-cost', '--escalate-bar', '--bar', '--samples', '--policies', '--out', '--tasks', '--call-timeout']);
function validateArgv() {
  const fail = (msg) => { console.error(`✗ ABORT: ${msg}. Refusing to start.`); process.exit(1); };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) fail(`unexpected argument ${JSON.stringify(a)}`);
    const eq = a.indexOf('=');
    if (eq > 0) {
      const name = a.slice(0, eq);
      fail(VALUE_FLAGS.has(name) || BOOL_FLAGS.has(name)
        ? `${JSON.stringify(a)}: the --flag=value form is not supported; use ${name} <value>`
        : `unknown option ${JSON.stringify(name)}`);
    }
    if (BOOL_FLAGS.has(a)) continue;
    if (!VALUE_FLAGS.has(a)) fail(`unknown option ${JSON.stringify(a)}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) fail(`${a} needs a value (got ${v === undefined ? 'nothing' : JSON.stringify(v)})`);
    i += 1;
  }
}
validateArgv();
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const MOCK = flag('--mock');
const LIVE = flag('--live');
const CONFIRM = flag('--confirm');
// A cap is a finite number >= 0; 0 means "spend nothing". An unset or empty
// AQE_MAX_BUDGET_USD is not set; any other unusable value (NaN, text, negative,
// Infinity) refuses to start — never a silent uncapped run. `--max-cost` must be
// followed by a value; a following flag (`--max-cost --live`) is not a value.
// The lower of --max-cost and the env var wins, and messages name its source.
function maxCostArg() {
  const i = argv.indexOf('--max-cost');
  return i < 0 ? '5' : argv[i + 1]; // presence of a value is checked by validateArgv()
}
function parseCap(raw, name) {
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`✗ ABORT: ${name} must be a finite number >= 0 (got ${JSON.stringify(String(raw).slice(0, 40))}). Refusing to start.`);
    process.exit(1);
  }
  return n;
}
const CLI_CAP = parseCap(maxCostArg(), '--max-cost');
const ENV_CAP = parseCap(process.env.AQE_MAX_BUDGET_USD, 'AQE_MAX_BUDGET_USD');
const MAX_COST = ENV_CAP == null ? CLI_CAP : Math.min(CLI_CAP, ENV_CAP);
const CAP_SOURCE = ENV_CAP != null && ENV_CAP <= CLI_CAP ? 'AQE_MAX_BUDGET_USD' : '--max-cost';
const CAP_LABEL = `$${MAX_COST} (${CAP_SOURCE})`;
// #1608: the deadline for one provider call, in whole milliseconds (request,
// headers and body). Anything else (0, negative, fractional, `30s`, beyond the
// largest Node timer) refuses to start rather than running without a deadline.
function parseCallTimeout() {
  const i = argv.indexOf('--call-timeout');
  if (i < 0) return DEFAULT_CALL_TIMEOUT_MS;
  const raw = argv[i + 1]; // presence of a value is checked by validateArgv()
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!isValidCallTimeout(n)) {
    console.error(`✗ ABORT: --call-timeout must be a whole number of milliseconds from 1 to ${MAX_CALL_TIMEOUT_MS} (got ${JSON.stringify(String(raw).slice(0, 40))}). Refusing to start.`);
    process.exit(1);
  }
  return n;
}
const CALL_TIMEOUT_MS = parseCallTimeout();
const CALL_ESTIMATE = !flag('--no-call-estimate'); // pre-call worst-case estimate (#1525); off = post-response cap only
const ESCALATE_BAR = Number(opt('--escalate-bar', '0.7')); // P3 escalates below this self-confidence
const QUALITY_BAR = Number(opt('--bar', '0.8'));            // "clears the bar" for the Pareto pick
const SAMPLES = opt('--samples', 'all');
const POLICIES = opt('--policies', 'p1,p2,p3').split(',');
const OUT = opt('--out', null);
const KEEP_COMPLETIONS = flag('--keep-completions'); // store completion text for offline regrade (regrade.mjs)
const tasks = selectTasks(opt('--tasks', 'all'));

const WORKER_KEY = process.env.COG_QE_BENCH_WORKER_KEY || '';
const JUDGE_KEY = process.env.COG_QE_BENCH_JUDGE_KEY || '';

// Conservative per-tier $/Mtok estimates for PROJECTION ONLY (real runs read the
// receipt). Order-of-magnitude; deliberately high so projections don't under-call.
const PROJ_PRICE = { low: { in: 0.15, out: 0.6 }, mid: { in: 0.6, out: 2.4 }, high: { in: 3, out: 15 } };

const client = makeClient({ mock: MOCK, callTimeoutMs: CALL_TIMEOUT_MS });

// Conservative cost of ONE call, for the pre-dispatch cap check (#1525): about
// two characters per prompt token and the full maxTokens completion, at the
// projection prices. An estimate, not a guarantee — the server-side key cap is
// the hard ceiling.
function estimateCallUsd({ tier, messages, maxTokens }) {
  const p = PROJ_PRICE[tier];
  if (!p) return null;
  const chars = messages.reduce((s, m) => s + String(m.content ?? '').length, 0);
  return (Math.ceil(chars / 2) * p.in + (maxTokens ?? 1024) * p.out) / 1e6;
}

function log(...a) { console.log(...a); }

// ---- projection (no spend) ----
function projectCost() {
  let calls = 0, usd = 0;
  for (const task of tasks) {
    const n = SAMPLES === 'all' ? task.samples.length : Math.min(Number(SAMPLES), task.samples.length);
    const estTok = { in: 400, out: Math.min(task.maxTokens, 300) }; // conservative
    const perTier = (tier) => (estTok.in * PROJ_PRICE[tier].in + estTok.out * PROJ_PRICE[tier].out) / 1e6;
    for (const p of POLICIES) {
      for (let i = 0; i < n; i++) {
        if (p === 'p1') { calls += 1; usd += perTier('low'); }
        else if (p === 'p2') { calls += 1; usd += perTier('high'); }
        else if (p === 'p3') { calls += 2; usd += perTier('low') + perTier('high'); } // worst case: all escalate
      }
    }
  }
  return { calls, usd };
}

// ---- main ----
async function main() {
  const mode = MOCK ? 'mock' : (LIVE && CONFIRM ? 'live' : (LIVE ? 'projection' : 'mock'));
  log(`=== Cognitum QE cost-Pareto benchmark · mode=${mode} · policies=${POLICIES.join(',')} · tasks=${tasks.map((t) => t.id).join(',')} ===`);

  const proj = projectCost();
  log(`projected: ${proj.calls} calls · ~$${proj.usd.toFixed(4)} (conservative upper bound, P3 all-escalate, before fixture qualification) · cap ${CAP_LABEL} · call timeout ${CALL_TIMEOUT_MS} ms`);

  if (mode === 'projection') {
    log(proj.usd <= MAX_COST ? `✓ fits under the cap ${CAP_LABEL}. Re-run with --live --confirm to spend.` : `✗ EXCEEDS the cap ${CAP_LABEL}. Lower --samples or raise ${CAP_SOURCE}.`);
    return;
  }
  if (mode === 'live') {
    if (MAX_COST === 0) { log(`✗ ABORT: the cap is ${CAP_LABEL}: spend nothing. Refusing to start.`); process.exit(1); }
    if (proj.usd > MAX_COST) { log(`✗ ABORT: projection $${proj.usd.toFixed(4)} > the cap ${CAP_LABEL}. Refusing to start.`); process.exit(1); }
    if (!WORKER_KEY || !JUDGE_KEY) { log('✗ ABORT: --live needs COG_QE_BENCH_WORKER_KEY and COG_QE_BENCH_JUDGE_KEY.'); process.exit(1); }
  }

  // Unique per run (milliseconds + 48 random bits), so two runs appending to one
  // ledger file — the same --out, or the same moment — stay apart.
  const runId = `cognitum-qe-${mode}-${stamp()}-${randomBytes(6).toString('hex')}`;
  const outPath = OUT || join(__dirname, '..', '..', 'docs', 'benchmarks', 'runs', `${runId}.json`);
  const ledgerPath = outPath.replace(/\.json$/i, '') + '.ledger.jsonl';
  // #1632: a destination that can never hold the record refuses before anything is spent.
  try { assertPublishable(outPath); }
  catch (e) { console.error(`✗ ABORT: cannot publish the run-record to ${outPath}: ${e.message}. Refusing to start.`); process.exit(1); }
  // The ledger must be writable before anything is spent.
  try { mkdirSync(dirname(ledgerPath), { recursive: true }); appendFileSync(ledgerPath, ''); }
  catch (e) { log(`✗ ABORT: cannot write the spend ledger ${ledgerPath}: ${e.message}`); process.exit(1); }
  const onLedgerEntry = (e) => {
    // A failed append must not lose the entry: the run-record keeps every entry under `spend.entries`.
    try { appendFileSync(ledgerPath, JSON.stringify(e) + '\n'); }
    catch (err) { console.error(`⚠ spend ledger append failed (entry ${e.seq}, kept in the run-record's spend.entries): ${err.message}`); }
  };

  const report = await runBench({
    tasks, policies: POLICIES, client, mode, samples: SAMPLES, qualityBar: QUALITY_BAR, escalateBar: ESCALATE_BAR,
    maxCost: MAX_COST, keys: { worker: WORKER_KEY, judge: JUDGE_KEY }, revision: gitRevision(), mock: mode === 'mock', keepCompletions: KEEP_COMPLETIONS,
    runId, estimateCallUsd: CALL_ESTIMATE ? estimateCallUsd : null, onLedgerEntry,
    onTask: (task, _perPolicy, pick, entry) => printTaskTable(task, entry, pick),
  });
  if (Object.keys(report.resolvedModels).length) log(`\nresolved models: ${Object.entries(report.resolvedModels).map(([t, m]) => `${t}→${m}`).join('  ')}`);
  printSpend(report.spend, ledgerPath);
  emit(report, outPath);
}

function printSpend(s, ledgerPath) {
  const total = s.complete ? fmt$(s.totalUsd) : `unknown (known $${s.knownUsd}, ${s.unpricedCalls} unpriced call(s))`;
  log(`\nspend: ${s.calls} call(s) · total ${total} · cap ${s.cap == null ? 'none' : CAP_LABEL}${s.enforced ? '' : ' (not enforced in this mode)'}${CALL_ESTIMATE ? '' : ' · pre-call estimate OFF'}`);
  if (s.stopReason) log(`  dispatch stopped: ${s.stopReason} — ${s.stopDetail} (${s.refused} call(s) refused)`);
  if (s.timedOutCalls) log(`  timed out: ${s.timedOutCalls} call(s) got no complete response within ${CALL_TIMEOUT_MS} ms (unpriced: the provider may still bill them)`);
  if (s.overrunUsd) log(`  cap overrun: $${s.overrunUsd} (a call's price is only known after it returns)`);
  log(`  ledger ${ledgerPath} · reconciled ${s.reconciled.ok ? 'ok' : `MISMATCH ${JSON.stringify(s.reconciled)}`}`);
}

function gitRevision() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null; }
  catch { return null; }
}

function printTaskTable(task, entry, pick) {
  const perPolicy = entry.perPolicy;
  const hasScore = Object.values(perPolicy).some((a) => a.avgScore != null);
  const c = entry.counts;
  log(`\n▸ ${task.id} — ${task.title}  [oracle: ${task.oracleType}]`);
  log(`  fixtures: assigned ${c.assigned} · qualified ${c.qualified} · excluded ${c.excluded} · controls ${c.controls}${entry.fixture.hash ? ` · fixture ${entry.fixture.hash}` : ''}`);
  for (const e of entry.excluded) log(`    excluded ${e.sampleId}: ${e.reason} — ${e.detail}`);
  for (const e of entry.excludedMutants) log(`    excluded mutant ${e.sampleId}/${e.mutant}: ${e.reason}`);
  log(`  policy        scored  pass%   $/task      $/quality   esc%   p50ms${hasScore ? '   mut-score  valid  emit%' : ''}`);
  const pct = (x) => (x == null ? ' n/a' : `${(x * 100).toFixed(0).padStart(3)}%`);
  for (const [p, a] of Object.entries(perPolicy)) {
    const extra = hasScore ? `   ${(a.avgScore == null ? 'n/a' : a.avgScore.toFixed(2)).padStart(8)}  ${(a.avgValidity == null ? 'n/a' : a.avgValidity.toFixed(2)).padStart(5)}  ${pct(a.emissionRate).padStart(5)}` : '';
    const perTask = a.costComplete === false ? 'unpriced' : fmt$(a.avgCostUsd);
    log(`  ${p.padEnd(12)}  ${`${a.scored}/${a.qualified}`.padStart(6)}  ${pct(a.passRate).padStart(5)}  ${perTask.padStart(9)}  ${(a.usdPerQuality == null ? 'n/a' : fmt$(a.usdPerQuality)).padStart(10)}  ${(a.escalationRate * 100).toFixed(0).padStart(4)}%  ${String(a.latencyMs.p50).padStart(5)}${extra}`);
    if (a.costComplete === false) log(`    unpriced: ${a.unpricedCalls} call(s) without a price receipt · known subtotal $${a.knownCostUsd}`);
    if (a.unavailable) log(`    unavailable ${a.unavailable}: ${Object.entries(a.unavailableReasons).map(([k, v]) => `${k}×${v}`).join(', ')}`);
  }
  if (!pick.policy) log(`  → Pareto: INCONCLUSIVE — ${pick.reason}`);
  else log(`  → Pareto${pick.status === 'conclusive' ? '' : ' (INCONCLUSIVE: ' + pick.reason + ')'}: ${pick.clearedBar ? `${pick.policy} is cheapest clearing ${Math.round(pick.bar * 100)}% bar` : `NO policy clears ${Math.round(pick.bar * 100)}% — best is ${pick.policy}`} on ${pick.support} shared sample(s)`);
}
function emit(report, outPath) {
  log('\n===BENCH_JSON===');
  log(JSON.stringify(report));
  // #1632: publish atomically; success is only reported after the rename. On
  // failure the stdout JSON above is the full record and the file at outPath
  // (if any) is the previous complete record, untouched.
  try { publishFile(outPath, JSON.stringify(report, null, 2)); }
  catch (e) {
    console.error(`✗ run-record NOT published to ${outPath}: ${e.message}. Any previous file there is unchanged; the full record is the JSON after ===BENCH_JSON=== on stdout.`);
    process.exitCode = 1; // not exit(): a piped stdout must drain
    return;
  }
  log(`\nwrote ${outPath}`);
}

const fmt$ = (x) => x == null ? 'n/a' : `$${x < 0.001 ? x.toExponential(2) : x.toFixed(4)}`;
// Timestamp passed nowhere-sensitive; new Date() is fine in a normal script.
function stamp() { return new Date().toISOString().replace(/[:.]/g, '-'); }

main().catch((e) => { console.error('FATAL', e?.stack || e); process.exit(1); });
