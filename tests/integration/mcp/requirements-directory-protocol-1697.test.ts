/**
 * #1697: `requirements_validate` over MCP on a directory of requirement docs.
 *
 * Starts the built MCP server (dist/mcp/bundle.js) in an isolated temp
 * project with .md/.feature/.txt files under reqs/ (and a dependency README
 * under node_modules/), calls `requirements_validate {"requirementsPath":"reqs"}`
 * through the JSON-RPC protocol and checks the documents are counted. Before
 * the fix the directory reported requirementsAnalyzed: 0.
 *
 * There is no CLI entry point for this handler: `aqe task submit
 * validate-requirements` is refused because the requirements-validation
 * domain plugin has no handler for that task type.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const bundle = resolve('dist/mcp/bundle.js');

function makeProject(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1697-mcp-')));
  for (const dir of ['.git', 'fake-home', 'reqs/features', 'reqs/node_modules/dep', 'src']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture-1697' }));
  writeFileSync(join(root, 'reqs', 'login.md'), '# Login\nThe user can log in.\n');
  writeFileSync(join(root, 'reqs', 'features', 'checkout.feature'), 'Feature: Checkout\n  Scenario: pay\n');
  writeFileSync(join(root, 'reqs', 'notes.txt'), 'The system shall export CSV.\n');
  writeFileSync(join(root, 'reqs', 'node_modules', 'dep', 'README.md'), '# dependency\n');
  writeFileSync(join(root, 'src', 'app.ts'), 'export const x = 1;\n');
  return root;
}

function envFor(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, 'fake-home'), AQE_PROJECT_ROOT: root, AQE_HTTP_PORT: '0',
    AQE_SESSION_CACHE: 'off', AQE_LOOP_DETECTION_ENABLED: 'false', AQE_LLM_ROUTER_DISABLED: '1', AQE_WORKERS_ENABLED: 'false' };
  delete env.AQE_MEMORY_BACKEND;
  return env;
}

describe.skipIf(!existsSync(bundle) && !process.env.CI)('requirements_validate on a directory over the MCP protocol (#1697)', () => {
  let child: ChildProcessWithoutNullStreams;
  let root: string;
  let nextId = 0;
  let stderr = '';
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  function request(method: string, params: Record<string, unknown>): Promise<any> {
    const id = ++nextId;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}\n${stderr.slice(-2000)}`));
      }, 90000);
      pending.set(id, { resolve: resolvePromise, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const response = await request('tools/call', { name, arguments: args });
    expect(response.error, `${name}: ${JSON.stringify(response.error)}`).toBeUndefined();
    return JSON.parse(response.result.content[0].text);
  }

  beforeAll(async () => {
    root = makeProject();
    child = spawn(process.execPath, [bundle], { cwd: root, env: envFor(root), stdio: 'pipe' });
    child.stderr.on('data', data => { stderr += String(data); });
    createInterface({ input: child.stdout }).on('line', line => {
      let message: any;
      try { message = JSON.parse(line); } catch { return; }
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    });
    child.on('exit', code => {
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`Server exited ${code}: ${stderr.slice(-2000)}`));
      }
      pending.clear();
    });
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'requirements-1697', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const fleet = await call('fleet_init', { maxAgents: 2 });
    expect(fleet.success, JSON.stringify(fleet)).toBe(true);
  }, 360000);

  afterAll(async () => {
    // The MCP server can outlive a signal for seconds holding memory.db: wait for its exit.
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolvePromise => child.once('exit', resolvePromise));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      await exited;
      clearTimeout(timer);
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('counts the .md, .feature and .txt documents of a relative directory', async () => {
    const result = await call('requirements_validate', { requirementsPath: 'reqs', saveResults: false });

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(result.data.requirementsAnalyzed).toBe(3);
  }, 120000);

  it('counts nothing in a directory of source files only', async () => {
    const result = await call('requirements_validate', { requirementsPath: 'src', saveResults: false });

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(result.data.requirementsAnalyzed).toBe(0);
  }, 120000);

  it('still refuses a directory outside the project', async () => {
    const result = await call('requirements_validate', { requirementsPath: '../outside', saveResults: false });

    expect(result.success).toBe(false);
    expect(result.error).toContain('outside-project-root');
  }, 60000);
});
