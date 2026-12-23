/**
 * #1530: AgentBrowserCommandExecutor.executeAsync and RuVectorServerClient
 * started `spawn('npx', ...)` without a shell, which fails on Windows (npx is
 * npx.cmd). They must run node.exe + npm's npx-cli.js there, fail through their
 * existing error path when that file is missing, and stay exactly
 * `spawn('npx', ...)` in the current directory on Linux (#1540: the
 * agent-browser session and ruvector's relative --data-dir belong to the
 * project, so the cwd is kept).
 *
 * The platform is injected at the npm-cli-invocation module boundary.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  platform: 'win32' as NodeJS.Platform,
  cliPresent: true,
  node: 'C:\\Program Files\\nodejs\\node.exe',
  spawn: [] as Array<{ command: string; args: string[]; opts: Record<string, unknown> }>,
  stdout: '{"ok":true}',
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { EventEmitter: Emitter } = await import('node:events');
  const spawn = (command: string, args: string[], opts: Record<string, unknown>) => {
    state.spawn.push({ command, args: [...args], opts });
    const child = Object.assign(new Emitter(), {
      pid: 4242,
      stdout: new Emitter(),
      stderr: new Emitter(),
      kill: () => true,
    });
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(state.stdout));
      child.emit('close', 0);
    });
    return child;
  };
  return { ...actual, default: { ...actual, spawn }, spawn };
});

vi.mock('../../../src/shared/npm-cli-invocation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/npm-cli-invocation.js')>();
  const exists = (p: string) => state.cliPresent && /[\\/]npm[\\/]bin[\\/]np[mx]-cli\.js$/.test(p);
  return {
    ...actual,
    npmCliInvocation: (tool: 'npm' | 'npx') => actual.npmCliInvocation(tool, state.platform, state.node, exists),
    shellFreeCommand: (command: string, args: readonly string[]) =>
      actual.shellFreeCommand(command, args, state.platform, state.node, exists),
  };
});

import { AgentBrowserCommandExecutor } from '../../../src/integrations/browser/agent-browser/command-executor.js';
import { RuVectorServerClient } from '../../../src/integrations/ruvector/server-client.js';

const NPX_CLI = /[\\/]npm[\\/]bin[\\/]npx-cli\.js$/;

beforeEach(() => {
  state.platform = 'win32';
  state.cliPresent = true;
  state.spawn = [];
  state.stdout = '{"ok":true}';
});

describe('AgentBrowserCommandExecutor.executeAsync npx (#1530)', () => {
  it('should_runNodeWithNpxCli_when_win32', async () => {
    const result = await new AgentBrowserCommandExecutor({ sessionName: 's1' }).executeAsync('snapshot', ['-i']);

    expect(result).toEqual({ success: true, data: { ok: true } });
    const [call] = state.spawn;
    expect(call.command).toBe(state.node);
    expect(call.args[0]).toMatch(NPX_CLI);
    expect(call.args.slice(1)).toEqual(['agent-browser', '--session', 's1', 'snapshot', '-i']);
    expect(call.opts.shell).toBeUndefined();
  });

  it('should_keepPlainNpx_when_linux', async () => {
    state.platform = 'linux';

    await new AgentBrowserCommandExecutor({ sessionName: 's1', timeout: 1234 }).executeAsync('snapshot', ['-i']);

    expect(state.spawn).toEqual([{
      command: 'npx',
      args: ['agent-browser', '--session', 's1', 'snapshot', '-i'],
      opts: { timeout: 1234 },
    }]);
  });

  it('should_returnAnError_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;

    const result = await new AgentBrowserCommandExecutor().executeAsync('snapshot');

    expect(state.spawn).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/npx-cli\.js was not found/);
  });
});

describe('RuVectorServerClient.startServer npx (#1530)', () => {
  // A port nothing listens on, so the health poll fails fast.
  const config = { httpPort: 1, grpcPort: 2, dataDir: '.agentic-qe/vector-data', cors: false, startTimeout: 300 };
  const serverArgs = ['ruvector', 'server', '--port', '1', '--grpc-port', '2', '--data-dir', '.agentic-qe/vector-data'];

  beforeEach(() => {
    state.stdout = 'ruvector server listening';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('should_runNodeWithNpxCli_when_win32', async () => {
    await new RuVectorServerClient(config).startServer();

    const [call] = state.spawn;
    expect(call.command).toBe(state.node);
    expect(call.args[0]).toMatch(NPX_CLI);
    expect(call.args.slice(1)).toEqual(serverArgs);
    expect(call.opts.shell).toBeUndefined();
    expect(call.opts.cwd).toBeUndefined();
  });

  it('should_keepPlainNpx_when_linux', async () => {
    state.platform = 'linux';

    await new RuVectorServerClient(config).startServer();

    const [call] = state.spawn;
    expect(call.command).toBe('npx');
    expect(call.args).toEqual(serverArgs);
    expect(call.opts).toMatchObject({ stdio: ['ignore', 'pipe', 'pipe'], detached: false });
    expect(call.opts.cwd).toBeUndefined();
  });

  it('should_reject_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;

    await expect(new RuVectorServerClient(config).startServer()).rejects.toThrow(/npx-cli\.js was not found/);
    expect(state.spawn).toEqual([]);
  });
});
