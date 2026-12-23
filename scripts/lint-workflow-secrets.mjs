#!/usr/bin/env node
/**
 * Workflow secret lint (#1545, eval plan A17). Runs in CI.
 *
 *   node scripts/lint-workflow-secrets.mjs                 # lint .github/workflows; exit 1 on errors
 *   node scripts/lint-workflow-secrets.mjs --dir <path>    # lint another directory
 *   node scripts/lint-workflow-secrets.mjs --json
 *
 * Model-provider keys (Anthropic, OpenAI, OpenRouter, Gemini, ...) must never be
 * reachable from code a fork PR controls. Errors:
 *
 *   prt-head-checkout   `pull_request_target` workflow checks out or fetches the PR head
 *   secrets-dump        `toJSON(secrets)` exposes every secret
 *   key-workflow-env    provider key in workflow-level `env:`
 *   key-job-env         provider key in job-level `env:` / reusable-call `secrets:` / job `with:`
 *   key-no-environment  provider key in a step of a job without a protected `environment:`
 *   key-untrusted-event provider key in a job reachable from a fork-triggerable event
 *                       (pull_request without a same-repo guard; pull_request_target,
 *                       workflow_run, issue_comment, pull_request_review* at all)
 *   inherit-untrusted   `secrets: inherit` in a job reachable from such an event
 *
 * Warning (does not fail): key-shared — one provider key used by more than one
 * job. Each live lane should have its own spend-limited key.
 *
 * Reachability is judged from the workflow triggers and the job's `if:` text
 * (`github.event_name != 'x'`, `github.event_name == 'y'`, and same-repo guards
 * such as `github.event.pull_request.head.repo.full_name == github.repository`).
 * It is a static heuristic; docs/guides/eval-live-lane-template.md has the
 * reviewed pattern to copy.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const PROVIDER_WORDS =
  /(ANTHROPIC|CLAUDE|OPENAI|OPENROUTER|GEMINI|GOOGLE_AI|GOOGLE_GENAI|GOOGLE_GENERATIVE|VERTEX|MISTRAL|COHERE|GROQ|DEEPSEEK|TOGETHER|XAI|GROK|FIREWORKS|PERPLEXITY|BEDROCK|AZURE_OPENAI|HUGGINGFACE|HF_|REPLICATE|VOYAGE|OLLAMA_API)/;

/** True for a secret name that holds a model-provider credential. */
export function isProviderKey(name) {
  const n = String(name).toUpperCase();
  return PROVIDER_WORDS.test(n) && /(KEY|TOKEN|SECRET)$/.test(n);
}

/** Events a fork (or any outside user) can trigger. */
export const UNTRUSTED_EVENTS = [
  'pull_request',
  'pull_request_target',
  'pull_request_review',
  'pull_request_review_comment',
  'issue_comment',
  'workflow_run',
];

/** Untrusted events where a same-repo guard is enough (fork runs get no secrets there anyway). */
const GUARDABLE_EVENTS = new Set(['pull_request', 'pull_request_review', 'pull_request_review_comment']);

const SAME_REPO_GUARD =
  /(head\.repo\.full_name\s*==\s*github\.repository|github\.repository\s*==\s*github\.event\.pull_request\.head\.repo\.full_name|head\.repo\.fork\s*==\s*false|!\s*github\.event\.pull_request\.head\.repo\.fork)/;

const HEAD_REF =
  /(github\.event\.pull_request\.head\.(sha|ref)|github\.head_ref|refs\/pull\/|pull\/\$\{\{|\.pull_request\.number\s*\}\}\/(head|merge))/;
const HEAD_FETCH_CMD = /(gh\s+pr\s+checkout|git\s+fetch[^\n]*pull\/|git\s+checkout[^\n]*(head_ref|pull_request\.head))/;

/** Secret names referenced anywhere in `value` (`secrets.X` or `secrets['X']`). */
export function secretRefs(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const out = new Set();
  for (const m of text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)) out.add(m[1]);
  for (const m of text.matchAll(/secrets\[\s*['"]([^'"]+)['"]\s*\]/g)) out.add(m[1]);
  return [...out];
}

/** Trigger names of a workflow (`on:` as string, list or map). */
export function triggers(doc) {
  const on = doc?.on ?? doc?.true; // YAML 1.1 parsers turn a bare `on` into true
  if (!on) return [];
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.map(String);
  return Object.keys(on);
}

/** Untrusted events that can still reach a job, given its `if:` text. */
export function untrustedEventsReaching(workflowEvents, jobIf) {
  const cond = typeof jobIf === 'string' ? jobIf : jobIf === undefined ? '' : String(jobIf);
  const eqEvents = [...cond.matchAll(/event_name\s*==\s*['"]([a-z_]+)['"]/g)].map((m) => m[1]);
  const neEvents = new Set([...cond.matchAll(/event_name\s*!=\s*['"]([a-z_]+)['"]/g)].map((m) => m[1]));
  return workflowEvents.filter((e) => {
    if (!UNTRUSTED_EVENTS.includes(e)) return false;
    if (neEvents.has(e)) return false;
    if (eqEvents.length > 0 && !eqEvents.includes(e)) return false;
    if (GUARDABLE_EVENTS.has(e) && SAME_REPO_GUARD.test(cond)) return false;
    return true;
  });
}

/**
 * Lint one parsed workflow. Returns findings `{ file, job?, rule, level, message }`.
 * `keyUses` collects `{ secret, where }` for the cross-workflow key-shared warning.
 */
export function lintWorkflow(file, doc, keyUses = []) {
  const findings = [];
  const add = (rule, message, job, level = 'error') => findings.push({ file, job, rule, level, message });
  const events = triggers(doc);
  const isPrt = events.includes('pull_request_target');

  if (/toJSON\(\s*secrets\s*\)/.test(JSON.stringify(doc ?? {})))
    add('secrets-dump', 'toJSON(secrets) exposes every repository secret');

  for (const s of secretRefs(doc?.env).filter(isProviderKey))
    add('key-workflow-env', `provider key ${s} in workflow-level env: every job and step can read it`);

  for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
    if (!job || typeof job !== 'object') continue;
    const reach = untrustedEventsReaching(events, job.if);
    const steps = Array.isArray(job.steps) ? job.steps : [];

    if (isPrt && reach.includes('pull_request_target')) {
      for (const st of steps) {
        const uses = typeof st?.uses === 'string' ? st.uses : '';
        const ref = JSON.stringify(st?.with ?? {});
        if ((uses.startsWith('actions/checkout') && HEAD_REF.test(ref)) || HEAD_FETCH_CMD.test(String(st?.run ?? '')))
          add(
            'prt-head-checkout',
            `pull_request_target job checks out the PR head (${st.name ?? uses ?? 'run step'}); fork code would run with secrets and a write token`,
            jobId
          );
      }
    }

    const jobLevelKeys = [
      ...secretRefs(job.env),
      ...secretRefs(job.secrets === 'inherit' ? '' : job.secrets),
      ...secretRefs(job.with),
    ].filter(isProviderKey);
    for (const s of new Set(jobLevelKeys))
      add('key-job-env', `provider key ${s} at job level: scope it to the one step that calls the provider`, jobId);

    if (job.secrets === 'inherit' && reach.length > 0)
      add('inherit-untrusted', `secrets: inherit in a job reachable from ${reach.join(', ')}`, jobId);

    const stepKeys = new Set();
    for (const st of steps) for (const s of secretRefs(st).filter(isProviderKey)) stepKeys.add(s);
    const allKeys = new Set([...jobLevelKeys, ...stepKeys]);
    for (const s of allKeys) keyUses.push({ secret: s, where: `${file}#${jobId}` });

    if (stepKeys.size > 0 && !job.environment)
      add(
        'key-no-environment',
        `provider key ${[...stepKeys].join(', ')} used without a protected environment: (add one with a required reviewer)`,
        jobId
      );
    if (allKeys.size > 0 && reach.length > 0)
      add(
        'key-untrusted-event',
        `provider key ${[...allKeys].join(', ')} reachable from ${reach.join(', ')}; run live lanes on schedule/workflow_dispatch, or guard pull_request with a same-repo check`,
        jobId
      );
  }
  return findings;
}

export function sharedKeyWarnings(keyUses) {
  const by = new Map();
  for (const u of keyUses) by.set(u.secret, [...(by.get(u.secret) ?? []), u.where]);
  return [...by]
    .filter(([, where]) => where.length > 1)
    .map(([secret, where]) => ({
      file: where[0].split('#')[0],
      rule: 'key-shared',
      level: 'warning',
      message: `provider key ${secret} is used by ${where.length} jobs (${where.join(', ')}); give each live lane its own spend-limited key`,
    }));
}

export function lintWorkflowDir(dir) {
  const keyUses = [];
  const findings = [];
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)).sort()) {
    const doc = YAML.parse(readFileSync(join(dir, f), 'utf8'));
    findings.push(...lintWorkflow(f, doc, keyUses));
  }
  return [...findings, ...sharedKeyWarnings(keyUses)];
}

function main() {
  const args = process.argv.slice(2);
  const dir = args.includes('--dir') ? args[args.indexOf('--dir') + 1] : '.github/workflows';
  const findings = lintWorkflowDir(dir);
  if (args.includes('--json')) console.log(JSON.stringify(findings, null, 2));
  else
    for (const f of findings)
      console.log(`${f.level.toUpperCase()} ${f.file}${f.job ? `#${f.job}` : ''} [${f.rule}] ${f.message}`);
  const errors = findings.filter((f) => f.level === 'error').length;
  console.log(`workflow secret lint: ${errors} error(s), ${findings.length - errors} warning(s) in ${dir}`);
  process.exit(errors > 0 ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
