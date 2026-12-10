/**
 * Issue #1506: three agents in the agentic-qe-fleet Claude Code plugin call the advisor
 * helper (ADR-092). They used `node .claude/helpers/v3/advisor-call.cjs`, a file only
 * `aqe init` writes, so in a plugin-only install the advisor step failed with
 * MODULE_NOT_FOUND. The plugin now ships the helper and the agents call it through
 * `${CLAUDE_PLUGIN_ROOT}`, which Claude Code replaces with the plugin directory in plugin
 * agent bodies.
 *
 * These tests copy the plugin on its own into a scratch directory, take the command from
 * each agent's <advisor_protocol> block, expand `${CLAUDE_PLUGIN_ROOT}` the way Claude Code
 * does, and run it as a real process from an empty project directory. `aqe` / `npx` are
 * stubs on PATH that record their arguments, so no network or LLM call happens.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { privateTestDir } from '../../fixtures/npx-hostile-project';

const ROOT = resolve(__dirname, '..', '..', '..');
const PLUGIN_SRC = join(ROOT, 'plugins', 'agentic-qe-fleet');
const HELPER_SOURCE = 'assets/agents/v3/helpers/advisor-call.cjs';
const HELPER_COPIES = [
  '.claude/helpers/v3/advisor-call.cjs',
  '.claude/helpers/advisor-call.cjs',
  'plugins/agentic-qe-fleet/helpers/advisor-call.cjs',
];
const ADVISOR_AGENTS = ['qe-coverage-specialist', 'qe-fleet-commander', 'qe-test-architect'];
const POSIX = process.platform !== 'win32';

/** The fenced bash command inside the agent's <advisor_protocol> block. */
function advisorCommand(agentFile: string): string {
  const text = readFileSync(agentFile, 'utf8');
  const block = /<advisor_protocol>([\s\S]*?)<\/advisor_protocol>/.exec(text)?.[1] ?? '';
  const cmd = /```bash\n([\s\S]*?)\n```/.exec(block)?.[1];
  if (!cmd) throw new Error(`no advisor command in ${agentFile}`);
  return cmd;
}

/** Executable shell stub that records its argv (one per line) and prints `stdout`. */
function writeStub(dir: string, name: string, log: string, stdout: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\nprintf '%s\\n' '${stdout}'\n`);
  chmodSync(path, 0o755);
}

describe('advisor helper in a plugin-only install (#1506)', () => {
  let scratch: string;
  let pluginRoot: string;
  let project: string;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'aqe-plugin-advisor-1506-'));
    pluginRoot = join(scratch, 'plugin-cache', 'agentic-qe-fleet');
    cpSync(PLUGIN_SRC, pluginRoot, { recursive: true, filter: (src) => !src.includes('node_modules') });
    project = join(scratch, 'project');
    mkdirSync(project);
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it.each(HELPER_COPIES)('keeps %s byte-identical to the canonical helper', (copy) => {
    expect(readFileSync(join(ROOT, copy), 'utf8')).toBe(readFileSync(join(ROOT, HELPER_SOURCE), 'utf8'));
  });

  it.each(ADVISOR_AGENTS)('%s calls the helper the plugin ships', (agent) => {
    const cmd = advisorCommand(join(pluginRoot, 'agents', `${agent}.md`));
    expect(cmd.startsWith('node "${CLAUDE_PLUGIN_ROOT}/helpers/advisor-call.cjs" \\')).toBe(true);
    expect(cmd).toContain(`--agent ${agent}`);
    expect(existsSync(join(pluginRoot, 'helpers', 'advisor-call.cjs'))).toBe(true);
  });

  describe.runIf(POSIX)('runs the command as a real process', () => {
    let bin: string;
    let argLog: string;
    let preload: string;
    let npxCli: string;
    let privateCache: string;

    beforeAll(() => {
      privateCache = privateTestDir('plugin-advisor-1506-');
      bin = join(scratch, 'bin');
      mkdirSync(bin);
      symlinkSync(process.execPath, join(bin, 'node'));
      argLog = join(scratch, 'args.log');
      // The helper prefers npm's npx-cli.js installed with its node (#1541):
      // <prefix>/lib/node_modules/npm/bin. Make that prefix the scratch dir, so
      // the real npm next to the real node never runs.
      preload = join(scratch, 'exec-path.cjs');
      writeFileSync(preload, `process.execPath = ${JSON.stringify(join(bin, 'node'))};\n`);
      npxCli = join(scratch, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    });

    afterAll(() => {
      rmSync(privateCache, { recursive: true, force: true });
    });

    /** Run an agent's advisor command: `${CLAUDE_PLUGIN_ROOT}` expanded, cwd = the project. */
    function runAdvisor(agent: string, env: Record<string, string>) {
      const cmd = advisorCommand(join(pluginRoot, 'agents', `${agent}.md`))
        .replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot);
      rmSync(argLog, { force: true });
      return spawnSync('/bin/sh', ['-c', cmd], {
        cwd: project,
        encoding: 'utf8',
        timeout: 30_000,
        // Only the stub dir and the system dirs: no real `aqe`, no inherited provider keys.
        // XDG_CACHE_HOME: the npx route needs a parent no other user can write (#1541).
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: scratch, XDG_CACHE_HOME: privateCache, NODE_OPTIONS: `--require ${preload}`, ...env },
      });
    }

    const loggedArgs = (): string[] => readFileSync(argLog, 'utf8').trimEnd().split('\n');

    it('has no aqe on the sandbox PATH unless a stub puts it there', () => {
      expect(() => execFileSync('which', ['aqe'], { env: { PATH: `${bin}:/usr/bin:/bin` } })).toThrow();
    });

    it('the old project path does not exist in a plugin-only install', () => {
      const res = spawnSync('node', ['.claude/helpers/v3/advisor-call.cjs', '--agent', 'x', '--task', 't'], {
        cwd: project, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` },
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('Cannot find module');
    });

    it.each(ADVISOR_AGENTS)('%s: reaches `aqe llm advise` with the resolved provider', (agent) => {
      writeStub(bin, 'aqe', argLog, '{"advice":"stub-1506"}');
      try {
        const res = runAdvisor(agent, { ANTHROPIC_API_KEY: 'test-key-1506' });
        expect(res.stderr).toBe('');
        expect(res.status).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({ advice: 'stub-1506' });
        const args = loggedArgs();
        expect(args.slice(0, 2)).toEqual(['llm', 'advise']);
        expect(args[args.indexOf('--agent') + 1]).toBe(agent);
        expect(args[args.indexOf('--provider') + 1]).toBe('claude');
      } finally {
        rmSync(join(bin, 'aqe'), { force: true });
      }
    });

    it('without aqe on PATH, runs the agentic-qe package through npx, never `npx aqe`', () => {
      writeStub(bin, 'npx', argLog, '{"advice":"via-npx"}');
      try {
        const res = runAdvisor('qe-test-architect', { ANTHROPIC_API_KEY: 'test-key-1506' });
        expect(res.status).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({ advice: 'via-npx' });
        expect(loggedArgs().slice(0, 6)).toEqual([
          '-y', '--allow-scripts=better-sqlite3,hnswlib-node', '--package=agentic-qe', 'agentic-qe', 'llm', 'advise',
        ]);
      } finally {
        rmSync(join(bin, 'npx'), { force: true });
      }
    });

    it('prefers npm\'s npx-cli.js installed with node over npx on PATH (#1541)', () => {
      writeStub(bin, 'npx', argLog, '{"advice":"via-path-npx"}');
      mkdirSync(dirname(npxCli), { recursive: true });
      writeFileSync(npxCli, `require('fs').writeFileSync(${JSON.stringify(argLog)}, process.argv.slice(2).join('\\n'));\n`
        + "console.log(JSON.stringify({ advice: 'via-npx-cli' }));\n");
      try {
        const res = runAdvisor('qe-test-architect', { ANTHROPIC_API_KEY: 'test-key-1506' });
        expect(res.stderr).toBe('');
        expect(res.status).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({ advice: 'via-npx-cli' });
        expect(loggedArgs().slice(0, 6)).toEqual([
          '-y', '--allow-scripts=better-sqlite3,hnswlib-node', '--package=agentic-qe', 'agentic-qe', 'llm', 'advise',
        ]);
      } finally {
        rmSync(join(bin, 'npx'), { force: true });
        rmSync(join(scratch, 'lib'), { recursive: true, force: true });
      }
    });

    it('with no provider key, exits 4 with a JSON error instead of a missing-module crash', () => {
      const res = runAdvisor('qe-coverage-specialist', {});
      expect(res.status).toBe(4);
      expect(JSON.parse(res.stderr)).toMatchObject({ exit_code: 4 });
      expect(res.stderr).not.toContain('Cannot find module');
    });
  });
});
