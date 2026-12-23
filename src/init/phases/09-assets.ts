/**
 * Phase 09: Assets
 * Installs skills and agents
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  BasePhase,
  type InitContext,
} from './phase-interface.js';
import { createSkillsInstaller } from '../skills-installer.js';
import { createAgentsInstaller } from '../agents-installer.js';
import { createN8nInstaller } from '../n8n-installer.js';
import { retireShippedAssets } from '../retired-assets.js';
import {
  installBrowserEngine,
  detectBrowserEngine,
  diagnosePlatform,
  DEFAULT_VIBIUM_SPEC,
  type BrowserEngineInstallResult,
} from '../browser-engine-installer.js';
import { initializeOverlays } from '../../routing/qe-agent-registry.js';
import { detectAntigravityWorkspace } from '../antigravity-installer.js';
import type { AQEInitConfig } from '../types.js';

export interface AssetsResult {
  skillsInstalled: number;
  agentsInstalled: number;
  n8nAgents: number;
  n8nSkills: number;
  openCodeAgents: number;
  openCodeSkills: number;
  kiroAgents: number;
  kiroSkills: number;
  kiroHooks: number;
  platformsConfigured: string[];
  browserEngine?: BrowserEngineInstallResult;
  codexGuidance?: { policy: 'full' | 'compact' | 'none'; ownedBytes: number };
  /** #1017: retired shipped files removed from the project (exact path + shipped hash). */
  retiredAssetsRemoved?: string[];
  /** #1017: retired files left in place (edited, symlinked, or outside the project). */
  retiredAssetsKept?: string[];
  codexComponents?: {
    hooks: { status: string; error?: string };
    skills: { status: string; error?: string };
  };
  antigravityComponents?: {
    manifest: { status: string; error?: string };
    hooks: { status: string; error?: string };
    agents: { status: string; error?: string };
    skills: { status: string; error?: string };
  };
}

/**
 * Assets phase - installs skills and agents
 */
export class AssetsPhase extends BasePhase<AssetsResult> {
  readonly name = 'assets';
  readonly description = 'Install skills and agents';
  readonly order = 90;
  readonly critical = false;
  readonly requiresPhases = ['configuration'] as const;

  protected async run(context: InitContext): Promise<AssetsResult> {
    const config = context.config as AQEInitConfig;
    const { projectRoot, options } = context;

    // Auto-upgrade if version differs (v3.5.3+)
    const isVersionUpgrade = this.detectVersionUpgrade(context);

    // Determine overwrite mode: --upgrade flag, config setting, OR auto-mode with version change
    const shouldOverwrite = options.upgrade || config.skills.overwrite ||
      (options.autoMode && isVersionUpgrade);

    let skillsInstalled = 0;
    let agentsInstalled = 0;
    let n8nAgents = 0;
    let n8nSkills = 0;
    let openCodeAgents = 0;
    let openCodeSkills = 0;
    let kiroAgents = 0;
    let kiroSkills = 0;
    let kiroHooks = 0;
    let codexGuidance: AssetsResult['codexGuidance'];
    let codexComponents: AssetsResult['codexComponents'];
    let antigravityComponents: AssetsResult['antigravityComponents'];
    let retiredAssetsRemoved: string[] = [];
    let retiredAssetsKept: string[] = [];

    if (options.upgrade) {
      context.services.log(`  Upgrade mode: overwriting existing files`);
    } else if (options.autoMode && isVersionUpgrade) {
      context.services.log(`  Version upgrade detected: updating skills and agents`);
    }

    // Install skills (Claude Code surface — skipped with --no-claude, #532)
    if (!options.noClaude && config.skills.install) {
      const skillsInstaller = createSkillsInstaller({
        projectRoot,
        installV2Skills: config.skills.installV2,
        installV3Skills: config.skills.installV3,
        overwrite: shouldOverwrite,
      });

      const skillsResult = await skillsInstaller.install();
      skillsInstalled = skillsResult.installed.length;

      if (skillsResult.errors.length > 0) {
        context.services.warn(`Skills warnings: ${skillsResult.errors.join(', ')}`);
      }
    }

    // #1017: remove files earlier releases shipped under names the user's test
    // runner collects. Runs on EVERY init that manages the Claude skills, not
    // only --upgrade: plain `init --auto` on an existing install skips skills
    // that are already present, so without this the stale copies would never
    // leave. It is safe on every run because only an exact path whose content
    // still equals a shipped version is deleted (edited copies keep their whole
    // group), and the renamed replacements are installed so the skill keeps
    // working without --upgrade.
    if (!options.noClaude) {
      const retired = retireShippedAssets(projectRoot, {
        sourceSkillsDir: createSkillsInstaller({ projectRoot }).getSourceSkillsDir(),
      });
      retiredAssetsRemoved = retired.removed;
      retiredAssetsKept = retired.kept.flatMap((k) => k.files);
      for (const relPath of retired.removed) {
        context.services.log(`  Removed retired asset: ${relPath}`);
      }
      for (const relPath of [...retired.installed, ...retired.refreshed]) {
        context.services.log(`  Updated skill file: ${relPath}`);
      }
      for (const kept of retired.kept) {
        context.services.warn(`Kept ${kept.files.join(', ')}: ${kept.why}. ${kept.advice}.`);
      }
      for (const note of retired.replacementWarnings) {
        context.services.warn(`Skill file kept: ${note}.`);
      }
      if (retired.missingReplacements.length > 0) {
        context.services.warn(
          `Could not install ${retired.missingReplacements.join(', ')}; run "aqe init --upgrade" to refresh the skills.`,
        );
      }
    }

    // Install agents (Claude Code surface — skipped with --no-claude, #532)
    if (!options.noClaude) {
      try {
        const agentsInstaller = createAgentsInstaller({
          projectRoot,
          installQEAgents: true,
          installSubagents: true,
          overwrite: shouldOverwrite,
        });

        const agentsResult = await agentsInstaller.install();
        agentsInstalled = agentsResult.installed.length;

        if (agentsResult.errors.length > 0) {
          context.services.warn(`Agents warnings: ${agentsResult.errors.join(', ')}`);
        }
      } catch (error) {
        context.services.warn(`Agents install error: ${error instanceof Error ? error.message : error}`);
      }

      // Initialize overlay configs in agent registry for runtime use
      initializeOverlays(projectRoot);
    }

    // Browser setup is explicitly requested; normal init never downloads a browser.
    let browserEngine: BrowserEngineInstallResult | undefined;
    if (options.browserEngine === true && !options.minimal) {
      try {
        // Pre-flight check: if vibium is already on PATH, skip the loud
        // banner so we don't scare users on the common path.
        const detected = detectBrowserEngine();
        if (detected.status === 'ready') {
          browserEngine = {
            status: 'already-installed',
            version: detected.version,
            packageSpec: DEFAULT_VIBIUM_SPEC,
            platformHint: diagnosePlatform(),
          };
          context.services.log(
            `  Browser engine: vibium ${browserEngine.version} (already installed)`
          );
        } else {
          // Not installed → we're about to spawn `npm install -g vibium`
          // which can take 1–3 minutes on a cold cache. Tell the user.
          context.services.log(
            '  Browser engine: installing vibium via npm (this can take 1–3 minutes on first run; downloads Chrome for Testing)…'
          );
          browserEngine = installBrowserEngine({ skip: false });
          switch (browserEngine.status) {
            case 'installed':
              context.services.log(`  Browser engine: vibium ${browserEngine.version} installed`);
              break;
            case 'skipped':
              context.services.log('  Browser engine: skipped');
              break;
            case 'install-failed':
              context.services.warn(
                `Browser engine install failed (qe-browser skill will be unavailable until you run \`aqe init --browser-engine\`): ${browserEngine.message || 'unknown'}`
              );
              break;
            case 'npm-unavailable':
              context.services.warn(
                'Browser engine: npm not on PATH — install Node.js + npm, then `aqe init --browser-engine` to enable qe-browser'
              );
              break;
            // 'already-installed' handled by the pre-flight branch above
          }
        }

        // ADR-091 GAP-05: surface platform diagnostics when the host is one
        // where Vibium's first-run Chrome auto-download is known to fail.
        // Today that's just Linux aarch64 at v26.3.x; printed for both
        // `installed` and `already-installed` results. Non-fatal.
        if (browserEngine?.platformHint) {
          context.services.warn(
            `  Browser engine platform hint: ${browserEngine.platformHint.message}`
          );
        }
      } catch (error) {
        // M9 (devil's-advocate finding): the previous catch re-emitted the
        // raw error with no recovery path. Tell the user what's broken
        // AND how to recover so they aren't left guessing.
        const msg = error instanceof Error ? error.message : String(error);
        context.services.warn(
          `Browser engine install error: ${msg}\n` +
            `  qe-browser fleet skill will be unavailable until you run:\n` +
            `    npm install -g ${DEFAULT_VIBIUM_SPEC}\n` +
            `  Then re-run \`aqe init --browser-engine\` to verify. The rest of the AQE install will continue.`
        );
      }
    } else {
      browserEngine = { status: 'skipped', packageSpec: DEFAULT_VIBIUM_SPEC, message: options.minimal ? 'minimal mode' : 'browser setup not requested; run aqe init --browser-engine' };
    }

    // Install n8n platform (optional)
    if (options.withN8n) {
      const n8nInstaller = createN8nInstaller({
        projectRoot,
        installAgents: true,
        installSkills: true,
        overwrite: shouldOverwrite,
        n8nApiConfig: options.n8nApiConfig,
      });

      const n8nResult = await n8nInstaller.install();
      n8nAgents = n8nResult.agentsInstalled.length;
      n8nSkills = n8nResult.skillsInstalled.length;

      if (n8nResult.errors.length > 0) {
        context.services.warn(`N8n warnings: ${n8nResult.errors.join(', ')}`);
      }
    }

    // Install OpenCode platform (optional)
    const autoOpenCode = options.autoMode && existsSync(join(projectRoot, 'opencode.json'));
    if (options.withOpenCode || autoOpenCode) {
      const { createOpenCodeInstaller } = await import('../opencode-installer.js');
      const openCodeInstaller = createOpenCodeInstaller({
        projectRoot,
        installAgents: true,
        installSkills: true,
        // AQE tool .ts files are not in OpenCode's tool() format and are
        // redundant with the MCP server — never install them.
        installTools: false,
        overwrite: shouldOverwrite,
        // Database-free install => MCP server configured to run in-memory.
        memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined,
      });

      const ocResult = await openCodeInstaller.install();
      openCodeAgents = ocResult.agentsInstalled.length;
      openCodeSkills = ocResult.skillsInstalled.length;

      if (ocResult.errors.length > 0) {
        context.services.warn(`OpenCode warnings: ${ocResult.errors.join(', ')}`);
      }
    }

    context.services.log(`  Skills: ${skillsInstalled}`);
    context.services.log(`  Agents: ${agentsInstalled}`);
    if (options.withN8n) {
      context.services.log(`  N8n agents: ${n8nAgents}`);
      context.services.log(`  N8n skills: ${n8nSkills}`);
    }
    if (options.withOpenCode || autoOpenCode) {
      context.services.log(`  OpenCode agents: ${openCodeAgents}`);
      context.services.log(`  OpenCode skills: ${openCodeSkills}`);
    }

    // Install Kiro platform (optional)
    const autoKiro = options.autoMode && existsSync(join(projectRoot, '.kiro'));
    if (options.withKiro || autoKiro) {
      const { createKiroInstaller } = await import('../kiro-installer.js');
      const kiroInstaller = createKiroInstaller({
        projectRoot,
        installAgents: true,
        installSkills: true,
        installHooks: true,
        installSteering: true,
        overwrite: shouldOverwrite,
        memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined,
      });

      const kiroResult = await kiroInstaller.install();
      kiroAgents = kiroResult.agentsInstalled.length;
      kiroSkills = kiroResult.skillsInstalled.length;
      kiroHooks = kiroResult.hooksInstalled.length;

      if (kiroResult.errors.length > 0) {
        context.services.warn(`Kiro warnings: ${kiroResult.errors.join(', ')}`);
      }

      context.services.log(`  Kiro agents: ${kiroAgents}`);
      context.services.log(`  Kiro skills: ${kiroSkills}`);
      context.services.log(`  Kiro hooks: ${kiroHooks}`);
      context.services.log(`  Kiro steering: ${kiroResult.steeringInstalled.length}`);
      if (kiroResult.mcpConfigured) {
        context.services.log(`  Kiro MCP: .kiro/settings/mcp.json`);
      }
    }

    // Install additional coding agent platforms (P1: JSON-based MCP)
    const platformsConfigured: string[] = [];

    if (options.withCopilot || (options.autoMode && existsSync(join(projectRoot, '.vscode')))) {
      const { createCopilotInstaller } = await import('../copilot-installer.js');
      const installer = createCopilotInstaller({ projectRoot, overwrite: shouldOverwrite, memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined });
      const res = await installer.install();
      if (res.mcpConfigured) platformsConfigured.push('copilot');
      if (res.errors.length > 0) context.services.warn(`Copilot warnings: ${res.errors.join(', ')}`);
      if (res.mcpConfigured) context.services.log(`  Copilot MCP: ${res.configPath}`);
      if (res.rulesInstalled) context.services.log(`  Copilot rules: ${res.rulesPath}`);
    }

    if (options.withCursor || (options.autoMode && existsSync(join(projectRoot, '.cursor')))) {
      const { createCursorInstaller } = await import('../cursor-installer.js');
      const installer = createCursorInstaller({ projectRoot, overwrite: shouldOverwrite, memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined });
      const res = await installer.install();
      if (res.mcpConfigured) platformsConfigured.push('cursor');
      if (res.errors.length > 0) context.services.warn(`Cursor warnings: ${res.errors.join(', ')}`);
      if (res.mcpConfigured) context.services.log(`  Cursor MCP: ${res.configPath}`);
      if (res.rulesInstalled) context.services.log(`  Cursor rules: ${res.rulesPath}`);
    }

    if (options.withCline) {
      const { createClineInstaller } = await import('../cline-installer.js');
      const installer = createClineInstaller({ projectRoot, overwrite: shouldOverwrite, memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined });
      const res = await installer.install();
      if (res.mcpConfigured) platformsConfigured.push('cline');
      if (res.errors.length > 0) context.services.warn(`Cline warnings: ${res.errors.join(', ')}`);
      if (res.mcpConfigured) context.services.log(`  Cline MCP: ${res.configPath}`);
      if (res.modeInstalled) context.services.log(`  Cline mode: ${res.modePath}`);
    }

    if (options.withKiloCode || (options.autoMode && existsSync(join(projectRoot, '.kilocode')))) {
      const { createKiloCodeInstaller } = await import('../kilocode-installer.js');
      const installer = createKiloCodeInstaller({ projectRoot, overwrite: shouldOverwrite, memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined });
      const res = await installer.install();
      if (res.mcpConfigured) platformsConfigured.push('kilocode');
      if (res.errors.length > 0) context.services.warn(`Kilo Code warnings: ${res.errors.join(', ')}`);
      if (res.mcpConfigured) context.services.log(`  Kilo Code MCP: ${res.configPath}`);
      if (res.modeInstalled) context.services.log(`  Kilo Code mode: ${res.modePath}`);
    }

    if (options.withRooCode || (options.autoMode && existsSync(join(projectRoot, '.roo')))) {
      const { createRooCodeInstaller } = await import('../roocode-installer.js');
      const installer = createRooCodeInstaller({ projectRoot, overwrite: shouldOverwrite, memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined });
      const res = await installer.install();
      if (res.mcpConfigured) platformsConfigured.push('roocode');
      if (res.errors.length > 0) context.services.warn(`Roo Code warnings: ${res.errors.join(', ')}`);
      if (res.mcpConfigured) context.services.log(`  Roo Code MCP: ${res.configPath}`);
      if (res.modeInstalled) context.services.log(`  Roo Code mode: ${res.modePath}`);
    }

    // P2 platforms: Codex (TOML), Windsurf (JSON), Continue.dev (YAML)
    if (options.withCodex || (options.autoMode && existsSync(join(projectRoot, '.codex')))) {
      const { createCodexInstaller } = await import('../codex-installer.js');
      const installer = createCodexInstaller({
        projectRoot,
        overwrite: shouldOverwrite,
        installMcp: !options.noMcp,
        includeRuflo: options.withRuflo,
        guidancePolicy: options.codexGuidance,
        memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined,
      });
      const res = await installer.install();
      codexGuidance = { policy: res.guidancePolicy, ownedBytes: res.ownedGuidanceBytes };
      codexComponents = { hooks: res.components.hooks, skills: res.components.skills };
      if (res.mcpConfigured) platformsConfigured.push('codex');
      if (res.errors.length > 0) context.services.warn(`Codex warnings: ${res.errors.join(', ')}`);
      if (res.mcpConfigured) context.services.log(`  Codex MCP: ${res.configPath}`);
      if (res.agentsMdInstalled) context.services.log(`  Codex AGENTS.md: ${res.agentsMdPath}`);
      if (res.hooksConfigured) context.services.log(`  Codex hooks: ${res.hooksPath}`);
      if (res.skillsInstalled > 0) context.services.log(`  Codex skills: ${res.skillsInstalled} installed`);
      context.services.log(options.withRuflo
        ? '  Codex Ruflo integration: enabled'
        : '  Codex Ruflo integration: not installed (opt in with --with-ruflo)');
    }

    if (options.withWindsurf || (options.autoMode && existsSync(join(projectRoot, '.windsurf')))) {
      const { createWindsurfInstaller } = await import('../windsurf-installer.js');
      const installer = createWindsurfInstaller({ projectRoot, overwrite: shouldOverwrite, memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined });
      const res = await installer.install();
      if (res.mcpConfigured) platformsConfigured.push('windsurf');
      if (res.errors.length > 0) context.services.warn(`Windsurf warnings: ${res.errors.join(', ')}`);
      if (res.mcpConfigured) context.services.log(`  Windsurf MCP: ${res.configPath}`);
      if (res.rulesInstalled) context.services.log(`  Windsurf rules: ${res.rulesPath}`);
    }

    if (options.withContinueDev || (options.autoMode && existsSync(join(projectRoot, '.continue')))) {
      const { createContinueDevInstaller } = await import('../continuedev-installer.js');
      const installer = createContinueDevInstaller({ projectRoot, overwrite: shouldOverwrite, memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined });
      const res = await installer.install();
      if (res.mcpConfigured) platformsConfigured.push('continuedev');
      if (res.errors.length > 0) context.services.warn(`Continue.dev warnings: ${res.errors.join(', ')}`);
      if (res.mcpConfigured) context.services.log(`  Continue.dev MCP: ${res.configPath}`);
      if (res.rulesInstalled) context.services.log(`  Continue.dev rules: ${res.rulesPath}`);
    }

    if (options.withAntigravity || (options.autoMode && detectAntigravityWorkspace(projectRoot))) {
      const { createAntigravityInstaller } = await import('../antigravity-installer.js');
      const installer = createAntigravityInstaller({
        projectRoot,
        overwrite: shouldOverwrite,
        installMcp: !options.noMcp,
        memoryBackend: options.memoryBackend === 'memory' ? 'memory' : undefined,
      });
      const res = await installer.install();
      antigravityComponents = {
        manifest: res.components.manifest,
        hooks: res.components.hooks,
        agents: res.components.agents,
        skills: res.components.skills,
      };
      if (res.mcpConfigured) platformsConfigured.push('antigravity');
      if (res.errors.length > 0) context.services.warn(`Antigravity warnings: ${res.errors.join(', ')}`);
      if (res.manifestInstalled) context.services.log(`  Antigravity plugin: ${res.manifestPath}`);
      if (res.mcpConfigured) context.services.log(`  Antigravity MCP: ${res.configPath}`);
      if (res.rulesInstalled) context.services.log(`  Antigravity rules: ${res.rulesPath}`);
      if (res.hooksConfigured) context.services.log(`  Antigravity hooks: ${res.hooksPath}`);
      if (res.agentsInstalled > 0) context.services.log(`  Antigravity agents: ${res.agentsInstalled} installed`);
      if (res.skillsInstalled > 0) context.services.log(`  Antigravity skills: ${res.skillsInstalled} installed`);
    }

    if (platformsConfigured.length > 0) {
      context.services.log(`  Platforms configured: ${platformsConfigured.join(', ')}`);
    }

    return {
      skillsInstalled,
      agentsInstalled,
      n8nAgents,
      n8nSkills,
      openCodeAgents,
      openCodeSkills,
      kiroAgents,
      kiroSkills,
      kiroHooks,
      platformsConfigured,
      browserEngine,
      codexGuidance,
      codexComponents,
      antigravityComponents,
      retiredAssetsRemoved,
      retiredAssetsKept,
    };
  }

  /**
   * Detect if this is a version upgrade by comparing existing config version
   * with the new version being installed
   */
  private detectVersionUpgrade(context: InitContext): boolean {
    const newVersion = (context.config as AQEInitConfig).version;

    // Primary: compare version string in config.yaml
    const configPath = join(context.projectRoot, '.agentic-qe', 'config.yaml');
    if (existsSync(configPath)) {
      try {
        const content = readFileSync(configPath, 'utf-8');
        const versionMatch = content.match(/version:\s*"?([^"\n]+)"?/);
        const existingVersion = versionMatch?.[1];

        // Same version → not an upgrade
        if (existingVersion === newVersion) return false;
        // Different version → upgrade
        if (existingVersion !== undefined) return true;
      } catch {
        // Fall through to fallback detection
      }
    }

    // Fallback: if qe-* agent files already exist but config.yaml is missing
    // or unreadable, this is a reinstall whose previous Phase 12 never wrote
    // config.yaml (interrupted init, pre-3.5.3 install, etc.).
    // Safe to overwrite because user customizations live in agent-overrides/
    // (BMAD-002), not in the shipped agent files.
    const agentsDir = join(context.projectRoot, '.claude', 'agents', 'v3');
    try {
      return existsSync(agentsDir) &&
        readdirSync(agentsDir).some(e => e.endsWith('.md') && e.startsWith('qe-'));
    } catch {
      return false;
    }
  }
}

// Instance exported from index.ts
