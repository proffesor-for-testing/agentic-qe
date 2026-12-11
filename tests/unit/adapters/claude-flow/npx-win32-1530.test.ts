/**
 * #1530: the claude-flow/ruflo bridges start `npx --no-install <ruflo> ...`.
 * On Windows `npx` is npx.cmd, which execFile/spawn refuse to start without a
 * shell, so each bridge must run node.exe + npm's npx-cli.js instead, and take
 * its existing fallback when that file is missing. On Linux the call must stay
 * exactly `npx <args>` in the project directory (#1540: project cwd intended,
 * because `--no-install` resolves the project's own ruflo and ruflo keeps its
 * state in that directory).
 *
 * The platform is injected at the npm-cli-invocation module boundary (its
 * platform argument), never by changing process.platform.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  platform: 'win32' as NodeJS.Platform,
  cliPresent: true,
  node: 'C:\\Program Files\\nodejs\\node.exe',
  execFileSync: [] as Array<{ command: string; args: string[]; opts: Record<string, unknown> }>,
  execFileSyncOut: 'model: haiku\nconfidence: 90%\n',
  runCommandTree: [] as Array<{ command: string; args: string[]; opts: Record<string, unknown> }>,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFileSync = (command: string, args: string[], opts: Record<string, unknown>) => {
    state.execFileSync.push({ command, args: [...args], opts });
    return state.execFileSyncOut;
  };
  return { ...actual, default: { ...actual, execFileSync }, execFileSync };
});

vi.mock('../../../../src/adapters/claude-flow/process-tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/adapters/claude-flow/process-tree.js')>();
  return {
    ...actual,
    runCommandTree: async (command: string, args: string[], opts: Record<string, unknown>) => {
      state.runCommandTree.push({ command, args: [...args], opts });
      return 'Result:\n{"success":true,"trajectoryId":"t1"}\n';
    },
  };
});

vi.mock('../../../../src/shared/npm-cli-invocation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/shared/npm-cli-invocation.js')>();
  const exists = (p: string) => state.cliPresent && /[\\/]npm[\\/]bin[\\/]np[mx]-cli\.js$/.test(p);
  return {
    ...actual,
    npmCliInvocation: (tool: 'npm' | 'npx') => actual.npmCliInvocation(tool, state.platform, state.node, exists),
    shellFreeCommand: (command: string, args: readonly string[]) =>
      actual.shellFreeCommand(command, args, state.platform, state.node, exists),
  };
});

import { ModelRouterBridge } from '../../../../src/adapters/claude-flow/model-router-bridge.js';
import { PretrainBridge } from '../../../../src/adapters/claude-flow/pretrain-bridge.js';
import { runRufloTool, clearRufloTimeouts, projectKey } from '../../../../src/adapters/claude-flow/ruflo-tool.js';
import { ClaudeFlowAdapterImpl } from '../../../../src/init/enhancements/claude-flow-adapter.js';
import { resolveCliPackage } from '../../../../src/adapters/claude-flow/detect.js';

const PROJECT = process.cwd();
const NPX_CLI = /[\\/]npm[\\/]bin[\\/]npx-cli\.js$/;

function available<T extends object>(bridge: T, field: string): T {
  (bridge as Record<string, unknown>)[field] = true;
  return bridge;
}

beforeEach(() => {
  state.platform = 'win32';
  state.cliPresent = true;
  state.execFileSync = [];
  state.runCommandTree = [];
  state.execFileSyncOut = 'model: haiku\nconfidence: 90%\n';
  clearRufloTimeouts();
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ModelRouterBridge npx (#1530)', () => {
  const routeArgs = ['--no-install', resolveCliPackage(), 'hooks', 'model-route', '--task', 'fix typo'];

  it('should_runNodeWithNpxCli_when_win32', async () => {
    const bridge = available(new ModelRouterBridge({ projectRoot: PROJECT }), 'claudeFlowAvailable');

    const result = await bridge.routeTask('fix typo');

    expect(result.model).toBe('haiku');
    const [call] = state.execFileSync;
    expect(call.command).toBe(state.node);
    expect(call.args[0]).toMatch(NPX_CLI);
    expect(call.args.slice(1)).toEqual(routeArgs);
    expect(call.opts.cwd).toBe(PROJECT);
    expect(call.opts.shell).toBeUndefined();
  });

  it('should_keepPlainNpx_in_projectCwd_when_linux', async () => {
    state.platform = 'linux';
    const bridge = available(new ModelRouterBridge({ projectRoot: PROJECT }), 'claudeFlowAvailable');

    await bridge.routeTask('fix typo');
    await bridge.recordOutcome({ task: 't', model: 'haiku', outcome: 'success', timestamp: new Date() } as never);

    expect(state.execFileSync.map(c => c.command)).toEqual(['npx', 'npx']);
    expect(state.execFileSync[0].args).toEqual(routeArgs);
    expect(state.execFileSync[1].args.slice(0, 4)).toEqual(['--no-install', resolveCliPackage(), 'hooks', 'model-outcome']);
    expect(state.execFileSync.every(c => c.opts.cwd === PROJECT)).toBe(true);
  });

  it('should_fallBackToLocalRouting_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;
    const bridge = available(new ModelRouterBridge({ projectRoot: PROJECT }), 'claudeFlowAvailable');

    const result = await bridge.routeTask('fix typo');
    await bridge.recordOutcome({ task: 't', model: 'haiku', outcome: 'success', timestamp: new Date() } as never);

    expect(state.execFileSync).toEqual([]);
    expect(result.model).toBe('haiku'); // the local rule-based router
  });
});

describe('PretrainBridge npx (#1530)', () => {
  it('should_runNodeWithNpxCli_forAnalyzeAndTransfer_when_win32', async () => {
    state.execFileSyncOut = 'Transferred 3 patterns';
    const bridge = available(new PretrainBridge({ projectRoot: PROJECT }), 'claudeFlowAvailable');

    await bridge.analyze(PROJECT, 'shallow');
    const transfer = await bridge.transferPatterns('/other/project');

    expect(transfer.transferred).toBe(3);
    expect(state.execFileSync).toHaveLength(2);
    for (const call of state.execFileSync) {
      expect(call.command).toBe(state.node);
      expect(call.args[0]).toMatch(NPX_CLI);
      expect(call.args[1]).toBe('--no-install');
      expect(call.opts.cwd).toBe(PROJECT);
    }
    expect(state.execFileSync[0].args.slice(3, 5)).toEqual(['hooks', 'pretrain']);
    expect(state.execFileSync[1].args.slice(3, 6)).toEqual(['hooks', 'transfer', 'from-project']);
  });

  it('should_keepPlainNpx_when_linux', async () => {
    state.platform = 'linux';
    state.execFileSyncOut = 'Transferred 1 pattern';
    const bridge = available(new PretrainBridge({ projectRoot: PROJECT }), 'claudeFlowAvailable');

    await bridge.transferPatterns('/other/project', 0.5);

    expect(state.execFileSync).toEqual([{
      command: 'npx',
      args: ['--no-install', resolveCliPackage(), 'hooks', 'transfer', 'from-project', '--source', '/other/project', '--min-confidence', '0.5'],
      opts: { encoding: 'utf-8', timeout: 60000, cwd: PROJECT },
    }]);
  });

  it('should_reportAnError_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;
    const bridge = available(new PretrainBridge({ projectRoot: PROJECT }), 'claudeFlowAvailable');

    const transfer = await bridge.transferPatterns('/other/project');

    expect(state.execFileSync).toEqual([]);
    expect(transfer).toMatchObject({ transferred: 0, skipped: 0 });
    expect(transfer.error).toMatch(/npx-cli\.js was not found/);
  });
});

describe('runRufloTool npx (#1530)', () => {
  it('should_runNodeWithNpxCli_when_win32', async () => {
    const result = await runRufloTool('hooks_intelligence_trajectory-start', { task: 'x' }, { cwd: PROJECT, cliPkg: 'ruflo' });

    expect(result.ok).toBe(true);
    const [call] = state.runCommandTree;
    expect(call.command).toBe(state.node);
    expect(call.args[0]).toMatch(NPX_CLI);
    expect(call.args.slice(1, 5)).toEqual(['--no-install', 'ruflo', 'mcp', 'exec']);
    expect(call.opts.cwd).toBe(projectKey(PROJECT));
  });

  it('should_keepPlainNpx_when_linux', async () => {
    state.platform = 'linux';

    await runRufloTool('hooks_intelligence_trajectory-start', { task: 'x' }, { cwd: PROJECT, cliPkg: 'ruflo' });

    const [call] = state.runCommandTree;
    expect(call.command).toBe('npx');
    expect(call.args).toEqual(['--no-install', 'ruflo', 'mcp', 'exec', '--tool', 'hooks_intelligence_trajectory-start', '--params', '{"task":"x"}']);
    expect(call.opts.cwd).toBe(projectKey(PROJECT));
  });

  it('should_returnNotOk_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;

    const result = await runRufloTool('hooks_intelligence_trajectory-start', { task: 'x' }, { cwd: PROJECT, cliPkg: 'ruflo' });

    expect(state.runCommandTree).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(/npx-cli\.js was not found/);
  });
});

describe('ClaudeFlowAdapterImpl (init enhancements) npx (#1530)', () => {
  it('should_runNodeWithNpxCli_when_win32', async () => {
    const adapter = available(new ClaudeFlowAdapterImpl(), 'available');

    const routed = await adapter.routeModel('fix typo');
    await adapter.recordModelOutcome('fix typo', 'haiku', 'success');

    expect(routed.model).toBe('haiku');
    expect(state.execFileSync).toHaveLength(2);
    for (const call of state.execFileSync) {
      expect(call.command).toBe(state.node);
      expect(call.args[0]).toMatch(NPX_CLI);
      expect(call.args[1]).toBe('--no-install');
    }
  });

  it('should_keepPlainNpx_when_linux', async () => {
    state.platform = 'linux';
    const adapter = available(new ClaudeFlowAdapterImpl(), 'available');

    await adapter.runPretrain(PROJECT, 'shallow');

    const [call] = state.execFileSync;
    expect(call.command).toBe('npx');
    expect(call.args.slice(0, 1)).toEqual(['--no-install']);
    expect(call.args.slice(2)).toEqual(['hooks', 'pretrain', '--path', PROJECT, '--depth', 'shallow']);
    expect(call.opts).toEqual({ encoding: 'utf-8', timeout: 60000 });
  });

  it('should_takeTheFallback_withoutSpawning_when_win32AndNoNpxCli', async () => {
    state.cliPresent = false;
    const adapter = available(new ClaudeFlowAdapterImpl(), 'available');

    const routed = await adapter.routeModel('fix typo');
    const pretrain = await adapter.runPretrain(PROJECT);

    expect(state.execFileSync).toEqual([]);
    expect(routed).toEqual({ model: 'sonnet', confidence: 0.5 });
    expect(pretrain).toMatchObject({ success: false });
  });
});
