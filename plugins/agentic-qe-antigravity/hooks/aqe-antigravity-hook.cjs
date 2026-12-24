#!/usr/bin/env node
'use strict';

/**
 * Antigravity lifecycle hook adapter for Agentic QE.
 *
 * Translates Google Antigravity's strict camelCase protojson hook stdin/stdout
 * contract to/from the AQE hook runtime (`aqe-runtime.cjs` / `aqe-hook.cjs`).
 *
 * Contract guarantees:
 *   - Strict camelCase JSON output only (unknown keys cause protojson failure).
 *   - Fail-open on any runtime error, timeout, or missing binary.
 *   - `PreInvocation` gates on `invocationNum === 0` so routing context is
 *     injected at most once per user turn rather than after every tool round.
 *   - `Stop` always emits `{"decision":"allow"}` so it never traps the loop.
 */

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEDUP_MAX_ENTRIES = 128;
const DEDUP_MAX_BYTES = 65536;

function ensureRealDir(dir) {
  try {
    let st;
    try { st = fs.lstatSync(dir); } catch (e) {
      if (!e || e.code !== 'ENOENT') return false;
      fs.mkdirSync(dir, { recursive: true });
      st = fs.lstatSync(dir);
    }
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = canonicalizeValue(value[key]);
  }
  return out;
}

function hashToolCall(subcommand, input) {
  const toolCall = input && typeof input.toolCall === 'object' && input.toolCall !== null
    ? input.toolCall
    : {};
  const toolName = typeof toolCall.name === 'string' ? toolCall.name : '';
  const args = toolCall && typeof toolCall.args === 'object' && toolCall.args !== null
    ? canonicalizeValue(toolCall.args)
    : {};
  const strictFlags = subcommand === 'pre-edit'
    ? { strictFileGuard: process.env.AQE_STRICT_FILE_GUARD || '' }
    : subcommand === 'pre-command'
      ? { strictCommandGuard: process.env.AQE_STRICT_COMMAND_GUARD || '' }
      : {};
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ toolName, args, ...strictFlags }))
    .digest('hex')
    .slice(0, 16);
}

function buildDedupKey(subcommand, input) {
  const convId = typeof input.conversationId === 'string' && input.conversationId.trim()
    ? input.conversationId.trim()
    : '';
  const artifactDir = typeof input.artifactDirectoryPath === 'string' && input.artifactDirectoryPath.trim()
    ? input.artifactDirectoryPath.trim()
    : '';
  if (!convId || !artifactDir || !path.isAbsolute(artifactDir)) return null;

  if (subcommand === 'session-start') {
    return `${subcommand}:${convId}`;
  }
  if (subcommand === 'route') {
    const inv = typeof input.invocationNum === 'number' ? input.invocationNum : 0;
    const steps = typeof input.initialNumSteps === 'number' ? input.initialNumSteps : '';
    const promptHash = crypto
      .createHash('sha256')
      .update(typeof input.lastUserInput === 'string' ? input.lastUserInput : '')
      .digest('hex')
      .slice(0, 12);
    return `${subcommand}:${convId}:${inv}:${steps}:${promptHash}`;
  }
  if (
    subcommand === 'pre-command' ||
    subcommand === 'pre-edit' ||
    subcommand === 'post-command' ||
    subcommand === 'post-edit'
  ) {
    const toolId = input.toolCall && typeof input.toolCall === 'object' && typeof input.toolCall.id === 'string'
      ? input.toolCall.id.trim()
      : '';
    if (!toolId) return null;
    const callHash = hashToolCall(subcommand, input);
    return `${subcommand}:${convId}:${toolId}:${callHash}`;
  }
  if (subcommand === 'stop') {
    const execNum = typeof input.executionNum === 'number' ? input.executionNum : 0;
    const reason = typeof input.terminationReason === 'string' ? input.terminationReason : '';
    return `${subcommand}:${convId}:${execNum}:${reason}`;
  }
  return null;
}

function dedupStatePath(input) {
  if (!input || typeof input.artifactDirectoryPath !== 'string' || !input.artifactDirectoryPath.trim()) {
    return null;
  }
  const artifactDir = input.artifactDirectoryPath.trim();
  if (!path.isAbsolute(artifactDir)) return null;
  return path.join(artifactDir, 'scratch', '.aqe-hook-dedup.json');
}

function readDedupEntry(stateFile, key) {
  if (!stateFile || !key) return null;
  try {
    const st = fs.lstatSync(stateFile);
    if (!st.isFile() || st.isSymbolicLink() || st.size > DEDUP_MAX_BYTES) return null;
    const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
  } catch {
    return null;
  }
}

function writeDedupEntry(stateFile, key, response) {
  if (!stateFile || !key) return;
  try {
    const dir = path.dirname(stateFile);
    if (!ensureRealDir(dir)) return;
    let data = {};
    try {
      const st = fs.lstatSync(stateFile);
      if (st.isFile() && !st.isSymbolicLink() && st.size <= DEDUP_MAX_BYTES) {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
      }
    } catch { /* start fresh */ }
    data[key] = response;
    const keys = Object.keys(data);
    if (keys.length > DEDUP_MAX_ENTRIES) {
      for (const oldKey of keys.slice(0, keys.length - DEDUP_MAX_ENTRIES)) {
        delete data[oldKey];
      }
    }
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { flag: 'wx' });
    fs.renameSync(tmp, stateFile);
  } catch {
    // Best-effort only: dedup must never block or fail a hook.
  }
}

function readStdin() {
  try {
    const parsed = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
    // Only plain objects are valid hook payloads; null, arrays, numbers and
    // strings are treated as an empty payload so the adapter stays fail-open.
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function defaultFailOpen(subcommand) {
  if (subcommand === 'pre-command' || subcommand === 'pre-edit' || subcommand === 'stop') {
    return { decision: 'allow' };
  }
  return {};
}

function resolveProjectRoot(input) {
  const candidates = [
    typeof input.cwd === 'string' ? input.cwd : '',
    Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === 'string'
      ? input.workspacePaths[0]
      : '',
  ].filter(Boolean);

  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    try {
      const res = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        timeout: 1000,
        windowsHide: true,
      });
      if (res.status === 0 && res.stdout && res.stdout.trim()) {
        return res.stdout.trim();
      }
    } catch {
      // Fall back to workspace directory directly when git is unavailable.
    }
    return dir;
  }

  return '';
}

function resolveRuntimeShim(root) {
  const candidates = [
    process.env.AQE_ANTIGRAVITY_RUNTIME,
    path.join(__dirname, 'aqe-runtime.cjs'),
    path.join(root, '.claude', 'hooks', 'aqe-hook.cjs'),
  ].filter(Boolean);

  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function translateToolPayload(input, isPost) {
  const toolCall = input && typeof input.toolCall === 'object' && input.toolCall !== null
    ? input.toolCall
    : {};
  const toolArgs = toolCall && typeof toolCall.args === 'object' && toolCall.args !== null
    ? toolCall.args
    : {};
  const rawName = typeof toolCall.name === 'string' ? toolCall.name : '';
  const toolUseId = typeof toolCall.id === 'string' ? toolCall.id : undefined;

  let toolName = rawName;
  let toolInput = toolArgs;
  if (rawName === 'run_command') {
    toolName = 'Bash';
    toolInput = {
      command: typeof toolArgs.CommandLine === 'string'
        ? toolArgs.CommandLine
        : typeof toolArgs.command === 'string'
          ? toolArgs.command
          : '',
    };
  } else if (rawName === 'edit_file' || rawName === 'write_file') {
    toolName = rawName === 'write_file' ? 'Write' : 'Edit';
    toolInput = {
      file_path: typeof toolArgs.Path === 'string'
        ? toolArgs.Path
        : typeof toolArgs.path === 'string'
          ? toolArgs.path
          : '',
    };
  }

  const base = {
    session_id: typeof input.conversationId === 'string' ? input.conversationId : undefined,
    cwd: typeof input.cwd === 'string' ? input.cwd : undefined,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: toolUseId,
  };

  if (!isPost) {
    return { ...base, hook_event_name: 'PreToolUse' };
  }

  // Antigravity PostToolUse (https://antigravity.google/docs/hooks/#posttooluse)
  // documents `error` (the runtime error of a failed call, empty on success)
  // and, from App v2.38.0 / CLI v1.5.22, a free-text `result` that an earlier
  // PostToolUse hook may already have replaced. A non-empty `error` is an
  // observed failure.
  const errorText = typeof input.error === 'string' && input.error.trim() ? input.error : null;
  if (errorText) {
    return {
      ...base,
      hook_event_name: 'PostToolUseFailure',
      error: errorText,
      is_interrupt: false,
    };
  }

  // #1651: no structured exit code or terminal status is documented for
  // run_command, and a blank `error` is also what a missing, pending or
  // version-dependent result looks like. `result` is command output (or a
  // replacement of it), so an "exit code" line in it cannot establish status
  // either. Forward no tool_response for Bash: the shared resolver then
  // records no outcome (`bash-no-tool-response`), so no success sample is
  // learned and the tool-loop breaker is not reset. `result` text is never
  // forwarded.
  const toolResponse = (toolName === 'Edit' || toolName === 'Write') && toolInput.file_path
    ? { filePath: toolInput.file_path }
    : undefined;

  return {
    ...base,
    hook_event_name: 'PostToolUse',
    tool_response: toolResponse,
  };
}

function translateInputPayload(subcommand, input) {
  if (subcommand === 'session-start') {
    return {
      hook_event_name: 'SessionStart',
      session_id: typeof input.conversationId === 'string' ? input.conversationId : undefined,
      cwd: typeof input.cwd === 'string' ? input.cwd : undefined,
    };
  }
  if (subcommand === 'route') {
    return {
      hook_event_name: 'UserPromptSubmit',
      prompt: typeof input.lastUserInput === 'string' ? input.lastUserInput : '',
      session_id: typeof input.conversationId === 'string' ? input.conversationId : undefined,
      cwd: typeof input.cwd === 'string' ? input.cwd : undefined,
    };
  }
  if (subcommand === 'pre-command' || subcommand === 'pre-edit') {
    return translateToolPayload(input, false);
  }
  if (subcommand === 'post-command' || subcommand === 'post-edit') {
    return translateToolPayload(input, true);
  }
  return {
    hook_event_name: 'Stop',
    session_id: typeof input.conversationId === 'string' ? input.conversationId : undefined,
    cwd: typeof input.cwd === 'string' ? input.cwd : undefined,
  };
}

function formatRouteInjection(output) {
  if (!output || typeof output !== 'object') return {};

  const existing = output.hookSpecificOutput && typeof output.hookSpecificOutput.additionalContext === 'string'
    ? output.hookSpecificOutput.additionalContext.trim()
    : '';
  if (existing) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: existing,
          },
        },
      ],
    };
  }

  if (!output.recommendedAgent && !Array.isArray(output.domains) && !Array.isArray(output.guidance)) {
    return {};
  }

  const agent = typeof output.recommendedAgent === 'string' && output.recommendedAgent
    ? output.recommendedAgent
    : 'unspecified';
  const confidence = Number.isFinite(output.confidence)
    ? ` (${Math.round(output.confidence * 100)}% confidence)`
    : '';
  const domains = Array.isArray(output.domains) && output.domains.length
    ? ` Domains: ${output.domains.join(', ')}.`
    : '';
  const guidance = Array.isArray(output.guidance) && output.guidance.length
    ? ` Guidance: ${output.guidance.join('; ')}.`
    : '';

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `AQE routing recommends ${agent}${confidence}.${domains}${guidance}`,
        },
      },
    ],
  };
}

function formatPreToolDecision(output) {
  if (!output || typeof output !== 'object') {
    return { decision: 'allow' };
  }

  const hookOutput = output.hookSpecificOutput && typeof output.hookSpecificOutput === 'object'
    ? output.hookSpecificOutput
    : null;
  const isBlocked =
    output.decision === 'block' ||
    output.decision === 'deny' ||
    output.continue === false ||
    (hookOutput && hookOutput.permissionDecision === 'deny');

  if (!isBlocked) {
    return { decision: 'allow' };
  }

  const reason =
    (hookOutput && typeof hookOutput.permissionDecisionReason === 'string' && hookOutput.permissionDecisionReason) ||
    (typeof output.reason === 'string' && output.reason) ||
    (typeof output.stopReason === 'string' && output.stopReason) ||
    'Blocked by Agentic QE guardrail.';

  return {
    decision: 'deny',
    reason,
  };
}

function main() {
  const subcommand = process.argv[2];
  if (!subcommand) {
    writeJson({});
    process.exit(0);
  }

  const input = readStdin();

  // PreInvocation fires before every model call in a turn; gate turn-level
  // routing on invocationNum === 0 so it does not re-inject after tool results.
  if (subcommand === 'route') {
    if (typeof input.invocationNum === 'number' && input.invocationNum > 0) {
      writeJson({});
      process.exit(0);
    }
    if (typeof input.lastUserInput !== 'string' || !input.lastUserInput.trim()) {
      writeJson({});
      process.exit(0);
    }
  }

  const root = resolveProjectRoot(input);
  if (!root) {
    writeJson(defaultFailOpen(subcommand));
    process.exit(0);
  }

  const shim = resolveRuntimeShim(root);
  if (!shim) {
    writeJson(defaultFailOpen(subcommand));
    process.exit(0);
  }

  // When both the global `aqe` plugin and a workspace `.agents/plugins/agentic-qe`
  // plugin are enabled, Antigravity executes both hook entries sequentially for
  // the same event. Deduplicate per (conversationId, subcommand, event key) in
  // artifactDirectoryPath/scratch/ so guidance and outcomes are never doubled.
  const dedupFile = dedupStatePath(input);
  const dedupKey = buildDedupKey(subcommand, input);
  const prior = readDedupEntry(dedupFile, dedupKey);
  if (prior !== null) {
    if (subcommand === 'pre-command' || subcommand === 'pre-edit') {
      writeJson(prior && typeof prior === 'object' ? prior : { decision: 'allow' });
    } else if (subcommand === 'stop') {
      writeJson({ decision: 'allow' });
    } else {
      writeJson({});
    }
    process.exit(0);
  }

  const adapterTimeout = Number(process.env.AQE_ANTIGRAVITY_HOOK_TIMEOUT_MS) || 25000;
  const runtimeTimeout = Number(process.env.AQE_HOOK_TIMEOUT_MS)
    || Math.max(1000, adapterTimeout - 3000);

  function runAqe(command, extraArgs, payload) {
    return spawnSync(process.execPath, [shim, command, ...extraArgs, '--json'], {
      cwd: root,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: root,
        AQE_HOOK_TIMEOUT_MS: String(runtimeTimeout),
      },
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: adapterTimeout,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
  }

  const payload = translateInputPayload(subcommand, input);

  // Stop closes route learning (unobserved, #1481) and persists session state.
  if (subcommand === 'stop') {
    runAqe('post-route', [], payload);
    runAqe('session-end', ['--save-state'], payload);
    const out = { decision: 'allow' };
    writeDedupEntry(dedupFile, dedupKey, out);
    writeJson(out);
    process.exit(0);
  }

  const extraArgs = subcommand === 'post-command' || subcommand === 'post-edit'
    ? ['--from-hook-payload']
    : [];
  const result = runAqe(subcommand, extraArgs, payload);

  if (subcommand === 'session-start' || subcommand === 'post-command' || subcommand === 'post-edit') {
    writeDedupEntry(dedupFile, dedupKey, {});
    writeJson({});
    process.exit(0);
  }

  let parsed = null;
  if (result && result.stdout) {
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      parsed = null;
    }
  }

  if (subcommand === 'route') {
    const out = formatRouteInjection(parsed);
    writeDedupEntry(dedupFile, dedupKey, {});
    writeJson(out);
    process.exit(0);
  }

  if (subcommand === 'pre-command' || subcommand === 'pre-edit') {
    const out = formatPreToolDecision(parsed);
    writeDedupEntry(dedupFile, dedupKey, out);
    writeJson(out);
    process.exit(0);
  }

  writeJson({});
  process.exit(0);
}

module.exports = {
  translateToolPayload,
  translateInputPayload,
  formatRouteInjection,
  formatPreToolDecision,
  defaultFailOpen,
  buildDedupKey,
};

if (require.main === module) {
  try {
    main();
  } catch {
    // Never let an unexpected throw block Antigravity: emit the fail-open
    // response for this subcommand and exit cleanly.
    writeJson(defaultFailOpen(process.argv[2]));
    process.exit(0);
  }
}
