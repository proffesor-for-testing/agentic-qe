/**
 * Agentic QE v3 - Platform Command
 * Manage coding agent platform configurations.
 *
 * Subcommands:
 *   list   - List all supported platforms and their status
 *   setup  - Set up a specific platform by name
 *   verify - Verify a platform's configuration
 */

import { Command, Option } from 'commander';
import chalk from 'chalk';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  PLATFORM_REGISTRY,
  type PlatformId,
  type PlatformDefinition,
} from '../../init/platform-config-generator.js';
import { selectCodexSkills } from '../../init/codex-skill-manifest.js';
import {
  ANTIGRAVITY_CORE_AGENTS,
  ANTIGRAVITY_CORE_SKILLS,
  ANTIGRAVITY_PLUGIN_DIR,
} from '../../init/antigravity-installer.js';
import { toErrorMessage } from '../../shared/error-utils.js';

// ============================================================================
// Helpers
// ============================================================================

const VALID_PLATFORM_IDS = Object.keys(PLATFORM_REGISTRY) as PlatformId[];

// Literal import paths let esbuild include every installer in the shipped CLI.
const PLATFORM_INSTALLERS = {
  copilot: () => import('../../init/copilot-installer.js'),
  cursor: () => import('../../init/cursor-installer.js'),
  cline: () => import('../../init/cline-installer.js'),
  kilocode: () => import('../../init/kilocode-installer.js'),
  roocode: () => import('../../init/roocode-installer.js'),
  codex: () => import('../../init/codex-installer.js'),
  windsurf: () => import('../../init/windsurf-installer.js'),
  continuedev: () => import('../../init/continuedev-installer.js'),
  antigravity: () => import('../../init/antigravity-installer.js'),
} satisfies Record<PlatformId, () => Promise<unknown>>;

function isValidPlatformId(name: string): name is PlatformId {
  return VALID_PLATFORM_IDS.includes(name as PlatformId);
}

function getConfigStatus(projectRoot: string, platform: PlatformDefinition): {
  configExists: boolean;
  rulesExists: boolean;
} {
  const configPath = path.join(projectRoot, platform.configPath);
  const rulesPath = path.join(projectRoot, platform.rulesPath);
  return {
    configExists: existsSync(configPath),
    rulesExists: existsSync(rulesPath),
  };
}

function parseConfigFile(filePath: string, format: string): { valid: boolean; error?: string; data?: unknown } {
  try {
    const content = readFileSync(filePath, 'utf-8');
    if (format === 'json') {
      const data = JSON.parse(content);
      return { valid: true, data };
    }
    if (format === 'toml') {
      // Basic TOML validation: check it has content and key structure
      if (content.trim().length === 0) {
        return { valid: false, error: 'File is empty' };
      }
      return { valid: true };
    }
    if (format === 'yaml') {
      // Basic YAML validation: check it has content
      if (content.trim().length === 0) {
        return { valid: false, error: 'File is empty' };
      }
      return { valid: true };
    }
    return { valid: true };
  } catch (error) {
    return { valid: false, error: toErrorMessage(error) };
  }
}

function checkAqeEntry(filePath: string, _platform: PlatformDefinition): boolean {
  try {
    const content = readFileSync(filePath, 'utf-8');
    return content.includes('agentic-qe');
  } catch {
    return false;
  }
}

export interface PlatformVerificationCheck {
  label: string;
  passed: boolean;
  detail: string;
}

export interface PlatformVerificationResult {
  platform: PlatformId;
  passed: boolean;
  checks: PlatformVerificationCheck[];
}

export interface PlatformVerificationOptions {
  expectMcp?: boolean;
  expectRuflo?: boolean;
  guidancePolicy?: 'full' | 'compact' | 'none';
}

function detectCodexGuidance(content: string): 'full' | 'compact' | 'none' | 'malformed' {
  const start = '<!-- BEGIN AGENTIC-QE CODEX -->';
  const end = '<!-- END AGENTIC-QE CODEX -->';
  const blocks = content.match(/<!-- BEGIN AGENTIC-QE CODEX -->[\s\S]*?<!-- END AGENTIC-QE CODEX -->/g) || [];
  if (blocks.length === 0) return content.includes(start) || content.includes(end) ? 'malformed' : 'none';
  return blocks[0]!.includes('Discover AQE tools and skills from their live schemas') ? 'compact' : 'full';
}

/** Inspect the complete installed surface for a platform without changing it. */
export function verifyPlatformConfiguration(
  projectRoot: string,
  platformId: PlatformId,
  options: PlatformVerificationOptions = {},
): PlatformVerificationResult {
  const platform = PLATFORM_REGISTRY[platformId];
  const checks: PlatformVerificationCheck[] = [];
  const add = (label: string, passed: boolean, detail: string): void => {
    checks.push({ label, passed, detail });
  };

  const expectMcp = options.expectMcp !== false;
  const configPath = path.join(projectRoot, platform.configPath);
  const configExists = existsSync(configPath);
  if (expectMcp) {
    add('Config file', configExists, configExists ? platform.configPath : `missing: ${platform.configPath}`);
  } else {
    add('MCP configuration', true, configExists ? `${platform.configPath} preserved` : 'intentionally disabled');
  }
  if (configExists && expectMcp) {
    const parsed = parseConfigFile(configPath, platform.configFormat);
    add('Config syntax', parsed.valid, parsed.valid
      ? `valid ${platform.configFormat.toUpperCase()}`
      : parsed.error || 'invalid configuration');
    add('AQE MCP entry', checkAqeEntry(configPath, platform), 'agentic-qe server entry');
  }

  const rulesPath = path.join(projectRoot, platform.rulesPath);
  const rulesExists = existsSync(rulesPath);
  if (platformId === 'codex') {
    const expected = options.guidancePolicy ?? 'full';
    const actual = rulesExists ? detectCodexGuidance(readFileSync(rulesPath, 'utf-8')) : 'none';
    add('Behavioral rules', expected === 'none' || rulesExists,
      expected === 'none' ? 'intentionally disabled' : (rulesExists ? platform.rulesPath : `missing: ${platform.rulesPath}`));
    add('Codex guidance', actual === expected, `selected=${expected}, detected=${actual}`);
  } else {
    add('Behavioral rules', rulesExists, rulesExists ? platform.rulesPath : `missing: ${platform.rulesPath}`);
  }

  if (platformId === 'codex') {
    const hooksPath = path.join(projectRoot, '.codex', 'hooks.json');
    let hookCommands: string[] = [];
    let hooksValid = false;
    if (existsSync(hooksPath)) {
      try {
        const parsed = JSON.parse(readFileSync(hooksPath, 'utf-8')) as { hooks?: unknown };
        hooksValid = Boolean(parsed.hooks && typeof parsed.hooks === 'object');
        hookCommands = JSON.stringify(parsed).match(/\.codex\/hooks\/[a-z0-9-]+\.cjs/gi) || [];
      } catch {
        hooksValid = false;
      }
    }
    add('Lifecycle hooks', hooksValid, hooksValid ? '.codex/hooks.json is valid' : 'missing or invalid .codex/hooks.json');

    const referencedAdapters = [...new Set(hookCommands.map((command) => command.split('/').pop()!))];
    const adaptersPresent = referencedAdapters.length > 0
      && referencedAdapters.every((file) => existsSync(path.join(projectRoot, '.codex', 'hooks', file)));
    add('Hook adapters', adaptersPresent,
      referencedAdapters.length > 0 ? `${referencedAdapters.length} referenced adapter(s)` : 'no Codex hook adapters referenced');

    const runtimes = [
      'aqe-runtime.cjs',
      ...(referencedAdapters.includes('ruflo-codex-hook.cjs') ? ['ruflo-runtime.cjs'] : []),
    ];
    const missingRuntimes = runtimes.filter((file) => !existsSync(path.join(projectRoot, '.codex', 'hooks', file)));
    add('Hook runtimes', missingRuntimes.length === 0,
      missingRuntimes.length === 0 ? `${runtimes.length} runtime(s) present` : `missing: ${missingRuntimes.join(', ')}`);

    const skillsPath = path.join(projectRoot, '.agents', 'skills');
    const requiredSkills = selectCodexSkills({ includeRuflo: options.expectRuflo === true });
    const missingSkills = requiredSkills
      .filter((skill) => !existsSync(path.join(skillsPath, skill.name, 'SKILL.md')))
      .map((skill) => skill.name);
    add('QE skills', missingSkills.length === 0, missingSkills.length === 0
      ? `${requiredSkills.length} required AQE skill(s) present`
      : `missing: ${missingSkills.join(', ')}`);
  }

  if (platformId === 'antigravity') {
    const pluginDir = path.join(projectRoot, ANTIGRAVITY_PLUGIN_DIR);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    let manifestValid = false;
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { name?: unknown };
        manifestValid = typeof parsed.name === 'string' && parsed.name.trim().length > 0;
      } catch {
        manifestValid = false;
      }
    }
    add('Plugin manifest', manifestValid, manifestValid
      ? `${ANTIGRAVITY_PLUGIN_DIR}/plugin.json is valid`
      : `missing or invalid ${ANTIGRAVITY_PLUGIN_DIR}/plugin.json`);

    const hooksPath = path.join(pluginDir, 'hooks.json');
    let hooksValid = false;
    if (existsSync(hooksPath)) {
      try {
        const parsed = JSON.parse(readFileSync(hooksPath, 'utf-8')) as Record<string, unknown>;
        const aqeHook = parsed['agentic-qe'] as Record<string, unknown> | undefined;
        hooksValid = Boolean(
          aqeHook &&
          typeof aqeHook === 'object' &&
          Array.isArray(aqeHook.SessionStart) &&
          Array.isArray(aqeHook.PreInvocation) &&
          Array.isArray(aqeHook.PreToolUse) &&
          Array.isArray(aqeHook.PostToolUse) &&
          Array.isArray(aqeHook.Stop),
        );
      } catch {
        hooksValid = false;
      }
    }
    add('Lifecycle hooks', hooksValid, hooksValid
      ? `${ANTIGRAVITY_PLUGIN_DIR}/hooks.json is valid`
      : `missing or invalid ${ANTIGRAVITY_PLUGIN_DIR}/hooks.json`);

    const adapterPresent = existsSync(path.join(pluginDir, 'hooks', 'aqe-antigravity-hook.cjs'));
    add('Hook adapter', adapterPresent, adapterPresent
      ? 'aqe-antigravity-hook.cjs present'
      : 'missing hooks/aqe-antigravity-hook.cjs');

    const runtimePresent = existsSync(path.join(pluginDir, 'hooks', 'aqe-runtime.cjs'));
    add('Hook runtime', runtimePresent, runtimePresent
      ? 'aqe-runtime.cjs present'
      : 'missing hooks/aqe-runtime.cjs');

    const agentsPath = path.join(pluginDir, 'agents');
    const missingAgents = ANTIGRAVITY_CORE_AGENTS
      .filter((agent) => !existsSync(path.join(agentsPath, `${agent.name}.md`)))
      .map((agent) => agent.name);
    add('QE agents', missingAgents.length === 0, missingAgents.length === 0
      ? `${ANTIGRAVITY_CORE_AGENTS.length} required QE agent(s) present`
      : `missing: ${missingAgents.join(', ')}`);

    const skillsPath = path.join(pluginDir, 'skills');
    const requiredSkillNames = [
      ...selectCodexSkills({ includeRuflo: false }).map((skill) => skill.name),
      ...ANTIGRAVITY_CORE_SKILLS,
    ];
    const missingSkills = requiredSkillNames
      .filter((name) => !existsSync(path.join(skillsPath, name, 'SKILL.md')));
    add('QE skills', missingSkills.length === 0, missingSkills.length === 0
      ? `${requiredSkillNames.length} required AQE skill(s) present`
      : `missing: ${missingSkills.join(', ')}`);
  }

  return { platform: platformId, passed: checks.every((check) => check.passed), checks };
}

// ============================================================================
// Platform Command
// ============================================================================

export function createPlatformCommand(): Command {
  const platformCmd = new Command('platform')
    .description('Manage coding agent platform configurations');

  // ── list ──────────────────────────────────────────────────────────────
  platformCmd
    .command('list')
    .description('List all supported platforms and their configuration status')
    .action(async () => {
      const projectRoot = process.cwd();

      console.log('');
      console.log(chalk.bold.blue('  Supported Platforms'));
      console.log(chalk.gray('  ─────────────────────────'));
      console.log('');

      const nameWidth = 22;
      const configWidth = 46;
      const statusWidth = 14;

      console.log(
        chalk.gray(
          `  ${'Platform'.padEnd(nameWidth)}${'Config Path'.padEnd(configWidth)}${'Status'.padEnd(statusWidth)}`
        )
      );
      console.log(chalk.gray(`  ${'─'.repeat(nameWidth + configWidth + statusWidth)}`));

      for (const id of VALID_PLATFORM_IDS) {
        const platform = PLATFORM_REGISTRY[id];
        const { configExists, rulesExists } = getConfigStatus(projectRoot, platform);
        const configured = configExists && rulesExists;
        const partial = configExists || rulesExists;

        const statusText = configured
          ? chalk.green('configured')
          : partial
          ? chalk.yellow('partial')
          : chalk.gray('not configured');

        console.log(
          `  ${chalk.white(platform.name.padEnd(nameWidth))}${chalk.gray(platform.configPath.padEnd(configWidth))}${statusText}`
        );
      }

      console.log('');
      console.log(chalk.gray('  Use "aqe platform setup <name>" to configure a platform'));
      console.log(chalk.gray('  Use "aqe init --with-all-platforms" to configure all at once'));
      console.log('');
    });

  // ── setup ─────────────────────────────────────────────────────────────
  platformCmd
    .command('setup <name>')
    .description('Set up a specific platform configuration')
    .option('--overwrite', 'Overwrite existing configuration files')
    .option('--with-ruflo', 'Add optional Ruflo guidance and lifecycle hooks (Codex only)')
    .addOption(new Option('--codex-guidance <mode>', 'Codex AGENTS.md guidance policy')
      .choices(['full', 'compact', 'none'])
      .default('full'))
    .action(async (name: string, options: { overwrite?: boolean; withRuflo?: boolean; codexGuidance?: 'full' | 'compact' | 'none' }) => {
      const projectRoot = process.cwd();

      if (!isValidPlatformId(name)) {
        console.log('');
        console.log(chalk.red(`  Unknown platform: ${name}`));
        console.log(chalk.gray(`  Valid platforms: ${VALID_PLATFORM_IDS.join(', ')}`));
        console.log('');
        process.exit(1);
      }

      const platform = PLATFORM_REGISTRY[name];
      console.log('');
      console.log(chalk.bold.blue(`  Setting up ${platform.name}`));
      console.log(chalk.gray('  ─────────────────────────────────'));
      console.log('');

      try {
        // Load the selected installer from a statically declared import.
        const installerModule = await PLATFORM_INSTALLERS[name]() as Record<string, unknown>;

        // Resolve the factory function name: create<Name>Installer
        const factoryName = `create${name.charAt(0).toUpperCase()}${name.slice(1).replace(/([a-z])([A-Z])/g, '$1$2')}Installer`;

        // Find the factory function (try common naming patterns)
        const possibleNames = [
          factoryName,
          `create${capitalize(name)}Installer`,
        ];

        let factory: ((opts: { projectRoot: string; overwrite?: boolean; guidancePolicy?: 'full' | 'compact' | 'none' }) => { install: () => Promise<unknown> }) | undefined;
        for (const fn of possibleNames) {
          if (typeof installerModule[fn] === 'function') {
            factory = installerModule[fn] as NonNullable<typeof factory>;
            break;
          }
        }

        if (!factory) {
          // Fallback: look for any exported create*Installer function
          for (const key of Object.keys(installerModule)) {
            if (key.startsWith('create') && key.endsWith('Installer') && typeof installerModule[key] === 'function') {
              factory = installerModule[key] as NonNullable<typeof factory>;
              break;
            }
          }
        }

        if (!factory) {
          console.log(chalk.red(`  Could not find installer factory for ${name}`));
          process.exit(1);
        }

        const installer = factory({
          projectRoot,
          overwrite: options.overwrite,
          ...(name === 'codex' ? {
            includeRuflo: options.withRuflo,
            guidancePolicy: options.codexGuidance,
          } : {}),
        });

        const result = await installer.install() as {
          success: boolean;
          manifestInstalled?: boolean;
          mcpConfigured?: boolean;
          rulesInstalled?: boolean;
          agentsMdInstalled?: boolean;
          hooksConfigured?: boolean;
          agentsInstalled?: number;
          skillsInstalled?: number;
          errors?: string[];
        };

        if (result.success) {
          console.log(chalk.green(`  ${platform.name} configured successfully`));
          if (result.manifestInstalled) {
            console.log(chalk.gray(`    Plugin manifest: ${ANTIGRAVITY_PLUGIN_DIR}/plugin.json`));
          }
          if (result.mcpConfigured) {
            console.log(chalk.gray(`    MCP config: ${platform.configPath}`));
          }
          if (result.rulesInstalled || result.agentsMdInstalled) {
            console.log(chalk.gray(`    Rules: ${platform.rulesPath}`));
          }
          if (name === 'codex') {
            if (result.hooksConfigured) console.log(chalk.gray('    Hooks: .codex/hooks.json'));
            console.log(chalk.gray(`    QE skills: ${result.skillsInstalled ?? 0} installed`));
            console.log(options.withRuflo
              ? chalk.green('    Ruflo integration: enabled')
              : chalk.gray('    Ruflo integration: not installed (opt in with --with-ruflo)'));
          }
          if (name === 'antigravity') {
            if (result.hooksConfigured) console.log(chalk.gray(`    Hooks: ${ANTIGRAVITY_PLUGIN_DIR}/hooks.json`));
            console.log(chalk.gray(`    QE agents: ${result.agentsInstalled ?? 0} installed`));
            console.log(chalk.gray(`    QE skills: ${result.skillsInstalled ?? 0} installed`));
          }
        } else {
          console.log(chalk.red(`  ${platform.name} setup failed`));
          if (result.errors) {
            for (const err of result.errors) {
              console.log(chalk.red(`    ${err}`));
            }
          }
          process.exit(1);
        }
      } catch (error) {
        console.log(chalk.red(`  Failed to set up ${platform.name}: ${toErrorMessage(error)}`));
        process.exit(1);
      }

      console.log('');
    });

  // ── verify ────────────────────────────────────────────────────────────
  platformCmd
    .command('verify <name>')
    .description('Verify a platform configuration is correct')
    .option('--no-mcp', 'Verify a deliberately MCP-free platform installation')
    .option('--with-ruflo', 'Require optional Ruflo guidance and lifecycle hooks (Codex only)')
    .addOption(new Option('--codex-guidance <mode>', 'Expected Codex AGENTS.md guidance policy')
      .choices(['full', 'compact', 'none'])
      .default('full'))
    .action(async (name: string, options: { mcp?: boolean; withRuflo?: boolean; codexGuidance?: 'full' | 'compact' | 'none' }) => {
      const projectRoot = process.cwd();

      if (!isValidPlatformId(name)) {
        console.log('');
        console.log(chalk.red(`  Unknown platform: ${name}`));
        console.log(chalk.gray(`  Valid platforms: ${VALID_PLATFORM_IDS.join(', ')}`));
        console.log('');
        process.exit(1);
      }

      const platform = PLATFORM_REGISTRY[name];
      console.log('');
      console.log(chalk.bold.blue(`  Verifying ${platform.name}`));
      console.log(chalk.gray('  ─────────────────────────────────'));
      console.log('');

      const verification = verifyPlatformConfiguration(projectRoot, name, {
        expectMcp: options.mcp !== false,
        expectRuflo: options.withRuflo,
        guidancePolicy: options.codexGuidance,
      });
      for (const check of verification.checks) {
        const message = `  [${check.passed ? 'pass' : 'fail'}] ${check.label}: ${check.detail}`;
        console.log(check.passed ? chalk.green(message) : chalk.red(message));
      }

      console.log('');
      if (verification.passed) {
        console.log(chalk.green(`  ${platform.name} configuration is valid`));
      } else {
        console.log(chalk.yellow(`  ${platform.name} configuration has issues`));
        console.log(chalk.gray(`  Run "aqe platform setup ${name}" to fix`));
        process.exitCode = 1;
      }
      console.log('');
    });

  return platformCmd;
}

// ============================================================================
// Helpers
// ============================================================================

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export default createPlatformCommand;
