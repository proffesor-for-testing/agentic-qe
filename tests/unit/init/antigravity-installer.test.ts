/**
 * Test: AntigravityInstaller & Workspace Detection
 * Verifies workspace plugin provisioning (.agents/plugins/agentic-qe/),
 * auto-detection markers, merge behavior, and platform verification.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANTIGRAVITY_CORE_AGENTS,
  ANTIGRAVITY_CORE_SKILLS,
  ANTIGRAVITY_PLUGIN_DIR,
  createAntigravityInstaller,
  detectAntigravityWorkspace,
  withAntigravityAgentModel,
} from '../../../src/init/antigravity-installer.js';
import { verifyPlatformConfiguration } from '../../../src/cli/commands/platform.js';

describe('AntigravityInstaller', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aqe-antigravity-unit-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('installs complete native workspace plugin in a fresh project', async () => {
    const installer = createAntigravityInstaller({ projectRoot: tempDir });
    const result = await installer.install();

    expect(result.success).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.manifestInstalled).toBe(true);
    expect(result.mcpConfigured).toBe(true);
    expect(result.rulesInstalled).toBe(true);
    expect(result.hooksConfigured).toBe(true);
    expect(result.agentsInstalled).toBe(ANTIGRAVITY_CORE_AGENTS.length);
    expect(result.skillsInstalled).toBe(5 + ANTIGRAVITY_CORE_SKILLS.length);

    expect(result.components.manifest.status).toBe('installed');
    expect(result.components.mcp.status).toBe('installed');
    expect(result.components.rules.status).toBe('installed');
    expect(result.components.hooks.status).toBe('installed');
    expect(result.components.agents.status).toBe('installed');
    expect(result.components.skills.status).toBe('installed');

    const pluginDir = join(tempDir, ANTIGRAVITY_PLUGIN_DIR);
    const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf-8'));
    expect(manifest.name).toBe('agentic-qe');
    expect(typeof manifest.version).toBe('string');

    const mcpConfig = JSON.parse(readFileSync(join(pluginDir, 'mcp_config.json'), 'utf-8'));
    expect(mcpConfig.mcpServers['agentic-qe'].command).toBe('npx');
    expect(mcpConfig.mcpServers['agentic-qe'].cwd).toBe('${PLUGIN_ROOT}/../../..');
    expect(mcpConfig.mcpServers['agentic-qe'].env.AQE_MEMORY_PATH).toBe('.agentic-qe/memory.db');
    expect(mcpConfig.mcpServers['agentic-qe'].env.AQE_V3_MODE).toBe('true');

    const rules = readFileSync(join(pluginDir, 'rules', 'AGENTS.md'), 'utf-8');
    expect(rules).toContain('Quality Engineering Standards');
    expect(rules).toContain('fleet_init');

    const hooks = JSON.parse(readFileSync(join(pluginDir, 'hooks.json'), 'utf-8'));
    expect(hooks['agentic-qe']).toBeDefined();
    expect(Array.isArray(hooks['agentic-qe'].SessionStart)).toBe(true);
    expect(Array.isArray(hooks['agentic-qe'].PreInvocation)).toBe(true);
    expect(Array.isArray(hooks['agentic-qe'].PreToolUse)).toBe(true);
    expect(Array.isArray(hooks['agentic-qe'].PostToolUse)).toBe(true);
    expect(Array.isArray(hooks['agentic-qe'].Stop)).toBe(true);

    expect(existsSync(join(pluginDir, 'hooks', 'aqe-antigravity-hook.cjs'))).toBe(true);
    expect(existsSync(join(pluginDir, 'hooks', 'aqe-runtime.cjs'))).toBe(true);
    expect(existsSync(join(pluginDir, 'agents', 'qe-test-architect.md'))).toBe(true);
    expect(readFileSync(join(pluginDir, 'agents', 'qe-test-architect.md'), 'utf-8')).toMatch(/^model: pro$/m);
    expect(readFileSync(join(pluginDir, 'agents', 'qe-coverage-specialist.md'), 'utf-8')).toMatch(/^model: flash$/m);
    expect(existsSync(join(pluginDir, 'skills', 'aqe-test-change', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(pluginDir, 'skills', 'aqe-test-change', 'agents', 'openai.yaml'))).toBe(false);
    expect(existsSync(join(pluginDir, 'skills', 'aqe-test-change', 'agents'))).toBe(false);
    expect(existsSync(join(pluginDir, 'skills', 'qe-test-generation', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(pluginDir, 'skills', 'qe-test-generation', '.DS_Store'))).toBe(false);
    expect(existsSync(join(pluginDir, 'skills', 'mutation-testing', 'run-history.json'))).toBe(false);
  });

  it('supports database-free mode (AQE_MEMORY_BACKEND=memory, no AQE_MEMORY_PATH)', async () => {
    const installer = createAntigravityInstaller({
      projectRoot: tempDir,
      memoryBackend: 'memory',
    });
    const result = await installer.install();

    expect(result.success).toBe(true);
    const mcpConfig = JSON.parse(readFileSync(result.configPath, 'utf-8'));
    expect(mcpConfig.mcpServers['agentic-qe'].env).toEqual({
      AQE_MEMORY_BACKEND: 'memory',
      AQE_V3_MODE: 'true',
    });
  });

  it('respects installMcp: false while still installing manifest, rules, hooks, and skills', async () => {
    const installer = createAntigravityInstaller({
      projectRoot: tempDir,
      installMcp: false,
    });
    const result = await installer.install();

    expect(result.success).toBe(true);
    expect(result.mcpConfigured).toBe(false);
    expect(result.components.mcp.status).toBe('skipped');
    expect(existsSync(result.configPath)).toBe(false);
    expect(existsSync(result.manifestPath)).toBe(true);
    expect(existsSync(result.rulesPath)).toBe(true);
    expect(existsSync(result.hooksPath)).toBe(true);

    const verified = verifyPlatformConfiguration(tempDir, 'antigravity', { expectMcp: false });
    expect(verified.passed).toBe(true);
  });

  it('preserves existing files when overwrite is false and merges custom servers/hooks when overwrite is true', async () => {
    const first = await createAntigravityInstaller({ projectRoot: tempDir }).install();
    expect(first.success).toBe(true);

    // Add a custom MCP server and custom hook group
    const mcp = JSON.parse(readFileSync(first.configPath, 'utf-8'));
    mcp.mcpServers['custom-server'] = { command: 'echo', args: ['hi'] };
    writeFileSync(first.configPath, JSON.stringify(mcp, null, 2));

    const hooks = JSON.parse(readFileSync(first.hooksPath, 'utf-8'));
    hooks['custom-lint'] = { Stop: [{ type: 'command', command: './lint.sh' }] };
    writeFileSync(first.hooksPath, JSON.stringify(hooks, null, 2));

    const second = await createAntigravityInstaller({ projectRoot: tempDir, overwrite: false }).install();
    expect(second.success).toBe(true);
    expect(second.components.mcp.status).toBe('preserved');
    expect(second.components.rules.status).toBe('preserved');

    const third = await createAntigravityInstaller({ projectRoot: tempDir, overwrite: true }).install();
    expect(third.success).toBe(true);
    expect(third.components.mcp.status).toBe('updated');

    const mergedMcp = JSON.parse(readFileSync(first.configPath, 'utf-8'));
    expect(mergedMcp.mcpServers['custom-server']).toBeDefined();
    expect(mergedMcp.mcpServers['agentic-qe']).toBeDefined();

    const mergedHooks = JSON.parse(readFileSync(first.hooksPath, 'utf-8'));
    expect(mergedHooks['custom-lint']).toBeDefined();
    expect(mergedHooks['agentic-qe']).toBeDefined();
  });

  it('passes verifyPlatformConfiguration after install and fails when a required asset is removed', async () => {
    const result = await createAntigravityInstaller({ projectRoot: tempDir }).install();
    expect(result.success).toBe(true);

    const passed = verifyPlatformConfiguration(tempDir, 'antigravity');
    expect(passed.passed).toBe(true);
    expect(passed.checks.map((c) => c.label)).toEqual(
      expect.arrayContaining([
        'Config file',
        'Config syntax',
        'AQE MCP entry',
        'Behavioral rules',
        'Plugin manifest',
        'Lifecycle hooks',
        'Hook adapter',
        'Hook runtime',
        'QE agents',
        'QE skills',
      ]),
    );

    rmSync(join(result.pluginDir, 'agents', 'qe-test-architect.md'));
    const missingAgent = verifyPlatformConfiguration(tempDir, 'antigravity');
    expect(missingAgent.passed).toBe(false);
    expect(missingAgent.checks.find((c) => c.label === 'QE agents')?.passed).toBe(false);

    rmSync(join(result.pluginDir, 'hooks', 'aqe-runtime.cjs'));
    const failed = verifyPlatformConfiguration(tempDir, 'antigravity');
    expect(failed.passed).toBe(false);
    expect(failed.checks.find((c) => c.label === 'Hook runtime')?.passed).toBe(false);
  });

  it('withAntigravityAgentModel injects or replaces the model tier in YAML frontmatter', () => {
    const inserted = withAntigravityAgentModel('---\nname: qe-test\ndomain: test\n---\nbody\n', 'pro');
    expect(inserted).toBe('---\nname: qe-test\ndomain: test\nmodel: pro\n---\nbody\n');

    const replaced = withAntigravityAgentModel('---\nname: qe-test\nmodel: opus\n---\nbody\n', 'flash');
    expect(replaced).toBe('---\nname: qe-test\nmodel: flash\n---\nbody\n');
  });
});

describe('detectAntigravityWorkspace()', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aqe-antigravity-detect-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns false for an empty project', () => {
    expect(detectAntigravityWorkspace(tempDir)).toBe(false);
  });

  it('does NOT falsely detect a Codex-only repo with only .codex/ and .agents/skills/', () => {
    mkdirSync(join(tempDir, '.codex'), { recursive: true });
    mkdirSync(join(tempDir, '.agents', 'skills', 'aqe-test-change'), { recursive: true });
    writeFileSync(join(tempDir, 'AGENTS.md'), '# Codex instructions\n');
    expect(detectAntigravityWorkspace(tempDir)).toBe(false);
  });

  // PR #1635 review: Gemini CLI / generic agent folders / Codex marketplaces
  // must not trigger `aqe init --auto` (or `--upgrade`) Antigravity installs.
  it('does NOT detect a plain Gemini CLI repo (GEMINI.md + .gemini/)', () => {
    writeFileSync(join(tempDir, 'GEMINI.md'), '# Gemini instructions\n');
    mkdirSync(join(tempDir, '.gemini'), { recursive: true });
    writeFileSync(join(tempDir, '.gemini', 'settings.json'), '{}\n');
    expect(detectAntigravityWorkspace(tempDir)).toBe(false);
  });

  it('does NOT detect a repo with only .agent/workflows/', () => {
    mkdirSync(join(tempDir, '.agent', 'workflows'), { recursive: true });
    writeFileSync(join(tempDir, '.agent', 'workflows', 'deploy.md'), '# deploy\n');
    expect(detectAntigravityWorkspace(tempDir)).toBe(false);
  });

  it.each(['_agents', '_agent', '.gemini-plugin'])('does NOT detect a repo with only %s/', (dir) => {
    mkdirSync(join(tempDir, dir), { recursive: true });
    expect(detectAntigravityWorkspace(tempDir)).toBe(false);
  });

  it('does NOT detect a Codex repo with a plugin marketplace at .agents/plugins/marketplace.json', () => {
    mkdirSync(join(tempDir, '.codex'), { recursive: true });
    mkdirSync(join(tempDir, '.agents', 'plugins'), { recursive: true });
    writeFileSync(join(tempDir, '.agents', 'plugins', 'marketplace.json'), '{"plugins":[]}\n');
    mkdirSync(join(tempDir, '.agents', 'skills', 'aqe-test-change'), { recursive: true });
    expect(detectAntigravityWorkspace(tempDir)).toBe(false);
  });

  it.each([
    ['.antigravity-plugin', 'dir'],
    ['.agents/plugins/agentic-qe', 'dir'],
    ['.agents/hooks.json', 'file'],
    ['.agents/rules', 'dir'],
  ] as const)('detects Antigravity workspace when %s exists', (marker, kind) => {
    const target = join(tempDir, marker);
    if (kind === 'dir') {
      mkdirSync(target, { recursive: true });
    } else {
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, '{}\n');
    }
    expect(detectAntigravityWorkspace(tempDir)).toBe(true);
  });
});
