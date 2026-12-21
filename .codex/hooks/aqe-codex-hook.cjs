#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

let input = {};
try {
  input = JSON.parse(require('node:fs').readFileSync(0, 'utf8') || '{}');
} catch {
  process.exit(0);
}

// The git top level, else the event's cwd itself (#1671): outside a git
// repository, or without a git binary, the hooks must still run. spawnSync
// does not throw when git is missing; it returns no stdout.
function resolveProjectRoot(cwd) {
  if (typeof cwd !== 'string' || !cwd || !require('node:fs').existsSync(cwd)) return '';
  const res = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    timeout: 1000,
    windowsHide: true,
  });
  const top = res.status === 0 && typeof res.stdout === 'string' ? res.stdout.trim() : '';
  return top || cwd;
}

const root = resolveProjectRoot(input.cwd);
if (!root) process.exit(0);

const subcommand = process.argv[2];
if (!subcommand) process.exit(0);

const codexShim = path.join(root, '.codex', 'hooks', 'aqe-runtime.cjs');
const shim = require('node:fs').existsSync(codexShim)
  ? codexShim
  : path.join(root, '.claude', 'hooks', 'aqe-hook.cjs');
const adapterTimeout = Number(process.env.AQE_CODEX_HOOK_TIMEOUT_MS) || 25000;
const runtimeTimeout = Number(process.env.AQE_HOOK_TIMEOUT_MS)
  || Math.max(1000, adapterTimeout - 3000);

function runAqe(command, extraArgs = []) {
  return spawnSync(process.execPath, [shim, command, ...extraArgs, '--json'], {
    cwd: root,
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: root,
      AQE_HOOK_TIMEOUT_MS: String(runtimeTimeout),
    },
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: adapterTimeout,
    maxBuffer: 4 * 1024 * 1024,
  });
}

// Stop runs the route-learning close before session cleanup. Stop observes no
// task result, so post-route gets no --success/--outcome and records the turn
// as unobserved (#1481). Both AQE commands emit internal telemetry, so return
// no Codex JSON.
if (subcommand === 'stop') {
  runAqe('post-route');
  runAqe('session-end', ['--save-state']);
  process.exit(0);
}

const result = runAqe(subcommand);

function parseStdout(stdout) {
  if (!stdout) return null;
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

// A PreToolUse deny is the one AQE decision Codex supports: forward it with
// its reason (Codex rejects a deny without one). Anything else (no decision,
// warnings, telemetry) is an empty response, which Codex treats as continue;
// Codex rejects permissionDecision "allow" and "ask" (#1653).
if (subcommand === 'pre-command' || subcommand === 'pre-edit') {
  const parsed = parseStdout(result.stdout);
  const hookOutput = parsed && typeof parsed.hookSpecificOutput === 'object' && parsed.hookSpecificOutput !== null
    ? parsed.hookSpecificOutput
    : null;
  if (hookOutput && hookOutput.permissionDecision === 'deny') {
    const reason = typeof hookOutput.permissionDecisionReason === 'string' && hookOutput.permissionDecisionReason.trim()
      ? hookOutput.permissionDecisionReason
      : 'Blocked by Agentic QE guardrail.';
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    })}\n`);
  }
  process.exit(0);
}

// The other commands produce AQE/Claude hook response shapes. Codex treats an
// empty successful response as continue, which preserves their side effects
// without forwarding unsupported permissionDecision or telemetry fields.
if (subcommand !== 'route') process.exit(0);

if (!result.stdout) process.exit(0);

let output;
try {
  output = JSON.parse(result.stdout);
} catch {
  process.exit(0);
}

// AQE route results are useful context but are not themselves a Codex hook
// response. Wrap them in the supported additional-context envelope.
if (!output.hookSpecificOutput) {
  const agent = output.recommendedAgent || 'unspecified';
  const confidence = Number.isFinite(output.confidence)
    ? ` (${Math.round(output.confidence * 100)}% confidence)`
    : '';
  const domains = Array.isArray(output.domains) && output.domains.length
    ? ` Domains: ${output.domains.join(', ')}.`
    : '';
  const guidance = Array.isArray(output.guidance) && output.guidance.length
    ? ` Guidance: ${output.guidance.join('; ')}.`
    : '';
  output = {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext:
        `AQE routing recommends ${agent}${confidence}.${domains}${guidance}`,
    },
  };
}

process.stdout.write(`${JSON.stringify(output)}\n`);
