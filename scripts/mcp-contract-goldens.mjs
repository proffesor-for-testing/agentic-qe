#!/usr/bin/env node
/**
 * MCP contract goldens (evals lane, part of #1543).
 *
 * One deterministic, offline, $0 request/response golden per advertised MCP
 * tool, run against the BUILT server (dist/mcp/bundle.js) over stdio in a
 * fresh empty fixture project per tool. For every case it checks:
 *   (a) the response contract (JSON-RPC envelope, JSON payload with a boolean
 *       `success`, isError === !success, non-empty error text, no stack trace);
 *   (b) empty-project truthfulness: explicit per-case assertions that nothing
 *       is invented (no findings, coverage, patterns or success on no data);
 *   (c) error shapes for bad input;
 *   (d) CLI-MCP parity, where the manifest maps a CLI command to a case;
 * and compares the normalized response with the committed golden.
 *
 * Inputs:  verification/mcp-goldens/manifest.json  (cases, skips, known failures)
 * Goldens: verification/mcp-goldens/goldens/<tool>.json
 *
 * Usage:
 *   node scripts/mcp-contract-goldens.mjs                  # check (CI)
 *   node scripts/mcp-contract-goldens.mjs --update         # refresh goldens (runs twice to prove determinism)
 *   node scripts/mcp-contract-goldens.mjs --tool memory_query,task_list
 *   node scripts/mcp-contract-goldens.mjs --json report.json --concurrency 2
 *   node scripts/mcp-contract-goldens.mjs --rules          # print normalization rules
 *
 * Exit: 0 = every case passes or is a recorded known failure / skip;
 *       1 = contract violation, assertion failure, golden drift, a known
 *           failure that now passes (remove it from the manifest), an
 *           unlisted tool, or an infrastructure error.
 *
 * --update observes every tool twice, in two fresh fixtures, and judges BOTH
 * observations as full checks (#1686): setup, transport, envelope,
 * assertions, CLI parity and known-failure semantics, with the replay also
 * compared against the first observation (drift = nondeterminism). A golden
 * is written only when every case of that tool passed (or is a recorded
 * known failure / skip) on both observations; otherwise nothing is written
 * for that tool, the existing golden stays byte-identical, and the run exits
 * 1. Replay failures are reported as status "replay-fail" with
 * observation: 2, separate from the per-case counts.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmptyFixture, removeFixture, runCli, startServer } from './mcp-goldens/client.mjs';
import { createNormalizer, NORMALIZATION_RULES } from './mcp-goldens/normalize.mjs';
import { checkEnvelope, classifyResponse, diffPaths, getPath, goldenView, ignorePaths, runAssertions } from './mcp-goldens/contract.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = join(REPO_ROOT, 'verification/mcp-goldens/manifest.json');
const GOLDEN_DIR = join(REPO_ROOT, 'verification/mcp-goldens/goldens');
const BUNDLE = join(REPO_ROOT, 'dist/mcp/bundle.js');
const CLI_BUNDLE = join(REPO_ROOT, 'dist/cli/bundle.js');

function parseArgs(argv) {
  const opts = { update: false, tools: null, json: null, concurrency: Math.min(4, Math.max(1, availableParallelism() - 1)), rules: false, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update') opts.update = true;
    else if (arg === '--rules') opts.rules = true;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--tool') opts.tools = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--json') opts.json = argv[++i];
    else if (arg === '--concurrency') opts.concurrency = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    else throw new Error(`unknown argument ${arg}`);
  }
  return opts;
}

export function goldenFile(tool) {
  return join(GOLDEN_DIR, `${tool.replace(/[^A-Za-z0-9_-]+/g, '__')}.json`);
}

function fixtureParent() {
  return process.env.AQE_GOLDENS_TMPDIR || join(tmpdir(), 'aqe-mcp-goldens');
}

/** Advertised tools/list from a throwaway fixture. */
async function listTools() {
  const root = createEmptyFixture(fixtureParent());
  const server = startServer({ bundle: BUNDLE, root });
  try {
    await server.initialize();
    const response = await server.request('tools/list', {});
    if (response.error) throw new Error(`tools/list failed: ${JSON.stringify(response.error)}`);
    return response.result.tools;
  } finally {
    await server.stop();
    removeFixture(root);
  }
}

async function runSetupCall(server, step) {
  const classified = classifyResponse(await server.callTool(step.tool, step.args ?? {}));
  return classified.outcome === 'success' ? undefined : `${step.tool}: ${JSON.stringify(classified.payload).slice(0, 300)}`;
}

/**
 * Poll a read-only tool until `waitFor` holds, so background work started at
 * boot (the two built-in seed patterns and their vectors, written once the
 * embedding model has loaded) has finished before the case runs. A timeout
 * is a setup failure, never a silent pass.
 */
async function waitForSettled(server, step) {
  const deadline = Date.now() + (step.timeoutMs ?? 60_000);
  let last;
  while (Date.now() < deadline) {
    last = classifyResponse(await server.callTool(step.tool, step.args ?? {}));
    if (last.outcome === 'success' && runAssertions(last.payload, [step.waitFor]).length === 0) return undefined;
    await new Promise(resolve => setTimeout(resolve, step.pollMs ?? 250));
  }
  return `settle: ${step.tool} did not reach ${JSON.stringify(step.waitFor)} within ${step.timeoutMs ?? 60_000}ms` +
    ` (${step.why ?? ''}); last: ${JSON.stringify(last?.payload).slice(0, 300)}`;
}

/** Run all cases of one tool in a fresh fixture; returns raw observations. */
async function observeTool(tool, spec, defaults) {
  const root = createEmptyFixture(fixtureParent());
  const observations = { setupErrors: [], cases: {}, cli: {} };
  const server = startServer({ bundle: BUNDLE, root, requestTimeoutMs: spec.timeoutMs ?? defaults.timeoutMs });
  try {
    await server.initialize();
    for (const step of spec.setup ?? defaults.setup) {
      const error = step.waitFor ? await waitForSettled(server, step) : await runSetupCall(server, step);
      if (error) observations.setupErrors.push(error);
    }
    for (const testCase of spec.cases ?? []) {
      if (testCase.skipped) continue;
      const started = Date.now();
      try {
        const response = await server.callTool(tool, testCase.args ?? {}, testCase.timeoutMs);
        observations.cases[testCase.name] = { response, ms: Date.now() - started };
      } catch (error) {
        observations.cases[testCase.name] = { infraError: error.message, ms: Date.now() - started };
      }
    }
  } catch (error) {
    observations.setupErrors.push(`server: ${error.message}`);
  } finally {
    await server.stop();
  }
  // CLI parity runs after the server has exited (it holds memory.db).
  for (const parity of spec.cli ?? []) {
    if (parity.skipped) continue;
    observations.cli[parity.name] = runCli({ cliBundle: CLI_BUNDLE, root, argv: parity.argv });
  }
  observations.root = root;
  return observations;
}

/** Extract the JSON document a CLI printed (it may print text before it). */
export function extractCliJson(stdout) {
  const start = stdout.search(/^[{[]/m);
  if (start < 0) return undefined;
  const body = stdout.slice(start);
  const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
  try { return JSON.parse(body.slice(0, end + 1)); } catch { return undefined; }
}

function evaluateTool(tool, spec, definition, obs, golden, update) {
  const results = [];
  const normalizer = opts => createNormalizer({ root: obs.root, repoRoot: REPO_ROOT, options: opts ?? [] });
  const newGolden = { tool, definition: { description: definition?.description, inputSchema: definition?.inputSchema }, cases: {}, cli: {} };

  if (!update && golden && JSON.stringify(golden.definition) !== JSON.stringify(newGolden.definition)) {
    results.push({ tool, case: '<definition>', status: 'fail', problems: ['tools/list definition changed; review and run --update', ...diffPaths(golden.definition, newGolden.definition)] });
  }
  for (const err of obs.setupErrors) results.push({ tool, case: '<setup>', status: 'fail', problems: [err] });

  const normalizedPayloads = {};
  for (const testCase of spec.cases ?? []) {
    if (testCase.skipped) { results.push({ tool, case: testCase.name, status: 'skipped', reason: testCase.skipped }); continue; }
    const seen = obs.cases[testCase.name];
    if (!seen) { results.push({ tool, case: testCase.name, status: 'fail', problems: ['no observation (setup failed)'] }); continue; }
    if (seen.infraError) { results.push({ tool, case: testCase.name, status: 'fail', problems: [`infrastructure: ${seen.infraError}`], ms: seen.ms }); continue; }
    const normalize = normalizer(testCase.normalize);
    const classified = classifyResponse(seen.response);
    const normalized = { ...classified, payload: ignorePaths(normalize(classified.payload), testCase.ignore) };
    normalizedPayloads[testCase.name] = classified.payload;
    const problems = [...checkEnvelope(seen.response, classified)];
    const expectOutcome = testCase.expect?.outcome ?? 'success';
    const errorish = classified.outcome === 'tool-error' || classified.outcome === 'rpc-error';
    if (expectOutcome === 'success' && classified.outcome !== 'success') problems.push(`expected success, got ${classified.outcome}: ${JSON.stringify(classified.payload).slice(0, 300)}`);
    if (expectOutcome === 'error' && !errorish) problems.push(`expected an error, got ${classified.outcome}: ${JSON.stringify(classified.payload).slice(0, 300)}`);
    problems.push(...runAssertions(classified.payload, testCase.expect?.assert));

    const compare = testCase.compare ?? 'exact';
    const view = goldenView(normalized, compare);
    newGolden.cases[testCase.name] = { request: { name: tool, arguments: testCase.args ?? {} }, compare, response: view };
    const drift = [];
    if (!update) {
      const stored = golden?.cases?.[testCase.name];
      if (!stored) drift.push('no golden for this case; run --update');
      else if (JSON.stringify(stored.request) !== JSON.stringify(newGolden.cases[testCase.name].request) || stored.compare !== compare) drift.push('case request/compare changed in the manifest; run --update');
      else drift.push(...diffPaths(stored.response, view).map(d => `golden drift: ${d}`));
    }
    results.push(judge(tool, testCase.name, problems, drift, testCase.knownFailure, seen.ms));
  }

  for (const parity of spec.cli ?? []) {
    const name = `cli:${parity.name}`;
    if (parity.skipped) { results.push({ tool, case: name, status: 'skipped', reason: parity.skipped }); continue; }
    const run = obs.cli[parity.name];
    const problems = [];
    const mcpPayload = normalizedPayloads[parity.mcpCase];
    let cliDoc;
    if (run.error || run.status !== (parity.expectExit ?? 0)) problems.push(`CLI exit ${run.status}${run.error ? ` (${run.error})` : ''}: ${(run.stderr || run.stdout).slice(-300)}`);
    else {
      cliDoc = parity.parse === 'text' ? { stdout: run.stdout } : extractCliJson(run.stdout);
      if (cliDoc === undefined) problems.push(`CLI output is not JSON: ${run.stdout.slice(0, 300)}`);
    }
    if (mcpPayload === undefined) problems.push(`MCP case "${parity.mcpCase}" has no observation`);
    if (cliDoc !== undefined && mcpPayload !== undefined) {
      for (const field of parity.fields ?? []) {
        const cliValue = getPath(cliDoc, field.cli);
        const mcpValue = getPath(mcpPayload, field.mcp);
        if (JSON.stringify(cliValue) !== JSON.stringify(mcpValue)) {
          problems.push(`parity ${field.cli} (CLI) = ${JSON.stringify(cliValue)?.slice(0, 160)} vs ${field.mcp} (MCP) = ${JSON.stringify(mcpValue)?.slice(0, 160)}`);
        }
      }
      problems.push(...runAssertions(cliDoc, parity.assert).map(f => `CLI ${f}`));
    }
    const normalize = normalizer(parity.normalize);
    newGolden.cli[parity.name] = { argv: parity.argv, exit: run.status, fields: (parity.fields ?? []).map(f => ({ ...f, value: normalize(getPath(cliDoc, f.cli)) ?? null })) };
    results.push(judge(tool, name, problems, [], parity.knownFailure));
  }
  return { results, newGolden };
}

function judge(tool, name, problems, drift, knownFailure, ms) {
  if (knownFailure) {
    if (problems.length === 0) return { tool, case: name, status: 'fail', ms, problems: [`known failure no longer reproduces (${knownFailure.reason}); remove knownFailure from the manifest`, ...drift] };
    if (drift.length) return { tool, case: name, status: 'fail', ms, problems: drift, drift, knownProblems: problems };
    return { tool, case: name, status: 'known-failure', ms, reason: knownFailure.reason, category: knownFailure.category, problems };
  }
  const all = [...problems, ...drift];
  return { tool, case: name, status: all.length ? 'fail' : 'pass', ms, problems: all, ...(drift.length ? { drift } : {}) };
}

const PASSING = new Set(['pass', 'skipped', 'known-failure']);

/**
 * Judge the --update replay (observation 2) as a full second check against
 * the golden built from observation 1. Every non-passing replay result
 * becomes a "replay-fail" carrying the original diagnostics.
 */
export function replayFailures(tool, secondResults) {
  return secondResults.filter(r => !PASSING.has(r.status)).map(r => {
    const onlyDrift = (r.drift?.length ?? 0) > 0 && r.drift.length === (r.problems ?? []).length && !r.knownProblems;
    const header = onlyDrift
      ? 'observation 2 is nondeterministic across fresh fixtures (add a normalization rule or compare:"shape"):'
      : 'observation 2 (replay in a fresh fixture) failed:';
    return { tool, case: r.case, status: 'replay-fail', observation: 2, ms: r.ms, problems: [header, ...(r.problems ?? [])] };
  });
}

async function runPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await worker(items[index], index);
    }
  }));
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.rules) { for (const r of NORMALIZATION_RULES) console.log(`- ${r.rule}: ${r.what} (${r.why})`); return 0; }
  for (const file of [BUNDLE, CLI_BUNDLE]) if (!existsSync(file)) throw new Error(`${file} missing: run npm run build first`);
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const started = Date.now();
  const advertised = await listTools();
  const definitions = new Map(advertised.map(t => [t.name, t]));
  const results = [];
  const notWritten = [];

  // Every advertised tool must be listed (covered or explicitly skipped) and vice versa.
  if (!opts.tools) {
    for (const name of definitions.keys()) if (!manifest.tools[name]) results.push({ tool: name, case: '<manifest>', status: 'fail', problems: ['advertised tool has no entry in verification/mcp-goldens/manifest.json'] });
    for (const name of Object.keys(manifest.tools)) if (!definitions.has(name)) results.push({ tool: name, case: '<manifest>', status: 'fail', problems: ['manifest lists a tool the server does not advertise'] });
  }
  const selected = Object.keys(manifest.tools).filter(name => definitions.has(name) && (!opts.tools || opts.tools.includes(name)));
  const runnable = [];
  for (const name of selected) {
    const spec = manifest.tools[name];
    if (!spec.skipped && !spec.noBadInput && !(spec.cases ?? []).some(c => c.kind === 'bad-input')) {
      results.push({ tool: name, case: '<manifest>', status: 'fail', problems: ['no bad-input case and no noBadInput reason'] });
    }
    if (spec.skipped) results.push({ tool: name, case: '<tool>', status: 'skipped', reason: spec.skipped });
    else runnable.push(name);
  }

  const toolStats = await runPool(runnable, opts.concurrency, async name => {
    const spec = manifest.tools[name];
    const toolStarted = Date.now();
    const golden = existsSync(goldenFile(name)) ? JSON.parse(readFileSync(goldenFile(name), 'utf8')) : undefined;
    const obs = await observeTool(name, spec, manifest.defaults);
    let evaluated;
    try {
      evaluated = evaluateTool(name, spec, definitions.get(name), obs, golden, opts.update);
      if (opts.update) {
        // Replay in a second fresh fixture: a full second check, also proving
        // determinism against the golden staged (in memory) from observation 1.
        const again = await observeTool(name, spec, manifest.defaults);
        try {
          const second = evaluateTool(name, spec, definitions.get(name), again, evaluated.newGolden, false);
          evaluated.results.push(...replayFailures(name, second.results));
        } finally { removeFixture(again.root); }
        const failing = evaluated.results.filter(r => !PASSING.has(r.status));
        if (failing.length === 0) {
          mkdirSync(GOLDEN_DIR, { recursive: true });
          writeFileSync(goldenFile(name), JSON.stringify(evaluated.newGolden, null, 2) + '\n');
        } else {
          notWritten.push(name);
          console.error(`[goldens] ${name}: golden NOT written (${failing.length} failing result(s)); existing golden left unchanged`);
        }
      }
    } finally {
      removeFixture(obs.root);
    }
    results.push(...evaluated.results);
    const line = evaluated.results.map(r => `${r.case}=${r.status}`).join(' ');
    console.error(`[goldens] ${name} (${Date.now() - toolStarted}ms) ${line}`);
    return { tool: name, ms: Date.now() - toolStarted };
  });

  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const skippedTools = results.filter(r => r.case === '<tool>' && r.status === 'skipped');
  const summary = {
    schemaVersion: 'mcp-contract-goldens-report/v1',
    mode: opts.update ? 'update' : 'check',
    advertisedTools: definitions.size,
    toolsRun: runnable.length,
    toolsSkipped: skippedTools.length,
    counts,
    ...(opts.update ? { goldensNotWritten: notWritten.sort() } : {}),
    runtimeMs: Date.now() - started,
    slowestTools: toolStats.sort((a, b) => b.ms - a.ms).slice(0, 5),
    results,
  };
  if (opts.json) writeFileSync(opts.json, JSON.stringify(summary, null, 2) + '\n');

  for (const r of results.filter(x => !PASSING.has(x.status) || (opts.verbose && x.status === 'known-failure'))) {
    console.log(`${r.status.toUpperCase()} ${r.tool} :: ${r.case}${r.observation ? ` (observation ${r.observation})` : ''}`);
    for (const p of r.problems ?? []) console.log(`    - ${p}`);
  }
  console.log(`\nMCP contract goldens (${summary.mode}): ${definitions.size} advertised, ${runnable.length} run, ${skippedTools.length} skipped tools; ` +
    Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ') + `; ${(summary.runtimeMs / 1000).toFixed(1)}s`);
  return results.some(r => !PASSING.has(r.status)) ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }, error => { console.error(`[goldens] ${error.stack ?? error}`); process.exitCode = 1; });
}
