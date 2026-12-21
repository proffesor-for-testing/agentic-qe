/**
 * MCP contract goldens — stdio client and fixture project.
 *
 * Drives the BUILT MCP server (dist/mcp/bundle.js) over newline-delimited
 * JSON-RPC, exactly as Claude Code does, inside a fresh throwaway fixture
 * project. The repository's own .agentic-qe/ stores are never opened: the
 * server runs with cwd, AQE_PROJECT_ROOT and HOME all pointing into the
 * fixture.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/** Environment shared by the MCP server and the CLI for every golden. */
export function fixtureEnv(root) {
  const env = { ...process.env };
  // Never inherit the operator's AQE_* settings (memory backend, log level,
  // project root ...): each golden must see the same configuration.
  for (const key of Object.keys(env)) if (key.startsWith('AQE_')) delete env[key];
  return {
    ...env,
    HOME: join(root, '.home'),
    USERPROFILE: join(root, '.home'),
    AQE_PROJECT_ROOT: root,
    AQE_HTTP_PORT: '0',
    AQE_SESSION_CACHE: 'off',
    AQE_LOOP_DETECTION_ENABLED: 'false',
    AQE_LLM_ROUTER_DISABLED: '1',
    AQE_WORKERS_ENABLED: 'false',
    AQE_LOG_LEVEL: 'silent',
    // No provider keys reach the server: goldens must be $0 and offline.
    ANTHROPIC_API_KEY: '',
    OPENAI_API_KEY: '',
    OPENROUTER_API_KEY: '',
    GEMINI_API_KEY: '',
    // npm/npx must not fetch packages: a tool that shells out to `npx <runner>`
    // in a project without that runner would otherwise download it.
    npm_config_offline: 'true',
    npm_config_yes: 'false',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    NO_COLOR: '1',
    CI: process.env.CI ?? '',
  };
}

/**
 * Create an empty project: a package.json, an empty src/ directory and a
 * .git directory marker so project-root detection stops here. No source,
 * tests, coverage, patterns or memory exist, so any finding a tool reports
 * on this project is fabricated.
 */
export function createEmptyFixture(parentDir) {
  mkdirSync(parentDir, { recursive: true });
  const root = realpathSync(mkdtempSync(join(parentDir, 'fixture-')));
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, '.home'));
  writeFileSync(join(root, 'package.json'),
    JSON.stringify({ name: 'mcp-golden-fixture', version: '0.0.0', private: true }, null, 2) + '\n');
  return root;
}

export function removeFixture(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

/** Start the MCP server for one fixture and return a small JSON-RPC client. */
export function startServer({ bundle, root, requestTimeoutMs = 60_000 }) {
  const child = spawn(process.execPath, [bundle], { cwd: root, env: fixtureEnv(root), stdio: 'pipe' });
  const pending = new Map();
  let nextId = 0;
  let stderr = '';
  let exited = false;
  const exitPromise = new Promise(resolve => child.once('exit', (code, signal) => {
    exited = true;
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP server exited (code=${code}, signal=${signal}): ${stderr.slice(-1500)}`));
    }
    pending.clear();
    resolve();
  }));
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-20_000); });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let message;
    try { message = JSON.parse(trimmed); } catch { return; }
    const waiter = message && pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  });

  function request(method, params, timeoutMs = requestTimeoutMs) {
    if (exited) return Promise.reject(new Error('MCP server is not running'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout after ${timeoutMs}ms: ${method} ${params?.name ?? ''}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function initialize() {
    const response = await request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'aqe-mcp-goldens', version: '1' },
    });
    if (response.error) throw new Error(`initialize failed: ${JSON.stringify(response.error)}`);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return response.result;
  }

  /**
   * Stop and WAIT for exit: the server can outlive SIGTERM for seconds while
   * it holds memory.db, so a fixture is only removed after the process is gone.
   */
  async function stop() {
    if (exited) return;
    child.stdin.end();
    child.kill('SIGTERM');
    const timer = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 10_000);
    await exitPromise;
    clearTimeout(timer);
  }

  return { request, initialize, stop, callTool: (name, args, timeoutMs) => request('tools/call', { name, arguments: args }, timeoutMs), stderr: () => stderr };
}

/** Run the built CLI in a fixture (after the server has exited). */
export function runCli({ cliBundle, root, argv, timeoutMs = 120_000 }) {
  const result = spawnSync(process.execPath, [cliBundle, ...argv], {
    cwd: root, env: fixtureEnv(root), encoding: 'utf8', timeout: timeoutMs,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error?.message };
}
