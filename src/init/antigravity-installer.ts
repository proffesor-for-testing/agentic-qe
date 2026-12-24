/**
 * Google Antigravity Platform Installer
 * Generates a native workspace plugin under `.agents/plugins/agentic-qe/`:
 *   - plugin.json        (Antigravity plugin manifest)
 *   - mcp_config.json    (Stdio MCP server entry rooted at workspace cwd)
 *   - rules/AGENTS.md    (Consolidated QE behavioral rules)
 *   - hooks.json         (Native camelCase lifecycle hooks)
 *   - hooks/             (Antigravity hook adapter + AQE runtime shim)
 *   - agents/            (11 specialized QE subagents routed across pro/flash)
 *   - skills/            (5 AQE workflow skills + 9 core QE skills)
 *
 * Follows the Codex/OpenCode/Kiro installer pattern (ADR-025).
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'fs';
import { createRequire } from 'module';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { toErrorMessage } from '../shared/error-utils.js';
import { findPackageRoot } from './find-package-root.js';
import { writeFileIfChanged } from './idempotent-write.js';
import { selectCodexSkills } from './codex-skill-manifest.js';
import {
  createPlatformConfigGenerator,
  type PlatformConfigGenerator,
} from './platform-config-generator.js';

// ============================================================================
// Constants & Workspace Detection
// ============================================================================

export const ANTIGRAVITY_PLUGIN_DIR = join('.agents', 'plugins', 'agentic-qe');

/**
 * 11 core specialized QE agents installed into `.agents/plugins/agentic-qe/agents/`
 * with Antigravity model tier routing (`pro` for heavy reasoning, `flash` for
 * focused execution) — matching `plugins/agentic-qe-antigravity`.
 */
export const ANTIGRAVITY_CORE_AGENTS: ReadonlyArray<{
  readonly name: string;
  readonly model: 'pro' | 'flash';
}> = [
  { name: 'qe-chaos-engineer', model: 'pro' },
  { name: 'qe-coverage-specialist', model: 'flash' },
  { name: 'qe-flaky-hunter', model: 'flash' },
  { name: 'qe-fleet-commander', model: 'pro' },
  { name: 'qe-performance-tester', model: 'flash' },
  { name: 'qe-quality-gate', model: 'flash' },
  { name: 'qe-regression-analyzer', model: 'pro' },
  { name: 'qe-requirements-validator', model: 'pro' },
  { name: 'qe-security-scanner', model: 'pro' },
  { name: 'qe-tdd-specialist', model: 'flash' },
  { name: 'qe-test-architect', model: 'pro' },
] as const;

/**
 * 9 core Tier-2/3 QE skills installed from `assets/skills/` alongside the 5
 * curated workflow skills from `.agents/skills/` — matching
 * `plugins/agentic-qe-antigravity`.
 */
export const ANTIGRAVITY_CORE_SKILLS: readonly string[] = [
  'chaos-engineering-resilience',
  'mutation-testing',
  'qe-chaos-resilience',
  'qe-coverage-analysis',
  'qe-quality-assessment',
  'qe-test-execution',
  'qe-test-generation',
  'risk-based-testing',
  'tdd-london-chicago',
] as const;

const IGNORED_SKILL_ENTRIES = new Set(['.DS_Store', 'run-history.json', 'openai.yaml']);

/**
 * Antigravity-specific workspace markers used for `aqe init --auto` detection.
 *
 * Deliberately narrow: auto-detection must only fire for workspaces that are
 * unambiguously Antigravity. It intentionally excludes:
 *   - `GEMINI.md` / `.gemini/` / `.gemini-plugin` (plain Gemini CLI repos)
 *   - `.agent/`, `_agents/`, `_agent/` (generic agent folders used by many tools)
 *   - a bare `.agents/`, `.agents/skills/` or `.agents/plugins/` (OpenAI Codex
 *     installs skills into `.agents/skills/` and plugin marketplaces at
 *     `.agents/plugins/marketplace.json`)
 *
 * Use `--with-antigravity` to install into any other workspace explicitly.
 */
export const ANTIGRAVITY_DETECTION_MARKERS = [
  '.antigravity-plugin',
  ANTIGRAVITY_PLUGIN_DIR,
  '.agents/hooks.json',
  '.agents/rules',
] as const;

/**
 * Detect whether `projectRoot` already contains Antigravity-specific workspace
 * markers (`.antigravity-plugin`, `.agents/plugins/agentic-qe/`,
 * `.agents/hooks.json`, `.agents/rules/`).
 */
export function detectAntigravityWorkspace(projectRoot: string): boolean {
  return ANTIGRAVITY_DETECTION_MARKERS.some((marker) => existsSync(join(projectRoot, marker)));
}

// ============================================================================
// Types
// ============================================================================

export interface AntigravityInstallerOptions {
  projectRoot: string;
  overwrite?: boolean;
  /** Whether to install the AQE MCP server entry. Defaults to true. */
  installMcp?: boolean;
  /**
   * Memory backend for this install. 'memory' => database-free: the MCP config
   * is written to run in-memory (AQE_MEMORY_BACKEND=memory, no AQE_MEMORY_PATH). (#533)
   */
  memoryBackend?: 'memory' | 'sqlite' | 'agentdb' | 'hybrid';
}

export interface AntigravityComponentOutcome {
  status: 'installed' | 'updated' | 'preserved' | 'skipped' | 'unavailable' | 'failed';
  error?: string;
}

export interface AntigravityInstallResult {
  success: boolean;
  manifestInstalled: boolean;
  mcpConfigured: boolean;
  rulesInstalled: boolean;
  hooksConfigured: boolean;
  agentsInstalled: number;
  skillsInstalled: number;
  errors: string[];
  pluginDir: string;
  manifestPath: string;
  configPath: string;
  rulesPath: string;
  hooksPath: string;
  agentsPath: string;
  skillsPath: string;
  components: {
    manifest: AntigravityComponentOutcome;
    mcp: AntigravityComponentOutcome;
    rules: AntigravityComponentOutcome;
    hooks: AntigravityComponentOutcome;
    agents: AntigravityComponentOutcome;
    skills: AntigravityComponentOutcome;
  };
}

// ============================================================================
// Helpers
// ============================================================================

function getInstalledAqeVersion(): string {
  if (typeof __CLI_VERSION__ !== 'undefined') return __CLI_VERSION__;
  const pkg = createRequire(import.meta.url)('../../package.json') as { version: string };
  return pkg.version;
}

function buildPluginManifest(): string {
  const manifest = {
    name: 'agentic-qe',
    version: getInstalledAqeVersion(),
    description:
      'Agentic Quality Engineering workspace plugin — MCP tools, QE behavioral rules, lifecycle hooks, 11 specialized QE agents, and 14 QE skills for Google Antigravity.',
    author: {
      name: 'Agentic QE',
      url: 'https://github.com/proffesor-for-testing/agentic-qe',
    },
    homepage: 'https://github.com/proffesor-for-testing/agentic-qe',
    repository: 'https://github.com/proffesor-for-testing/agentic-qe',
  };
  return JSON.stringify(manifest, null, 2) + '\n';
}

/**
 * Ensure an agent markdown file declares Antigravity's `model: pro|flash` tier
 * in its YAML frontmatter (updating an existing `model:` line or inserting one
 * right before the closing `---`).
 */
export function withAntigravityAgentModel(content: string, model: 'pro' | 'flash'): string {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) {
    return `---\nmodel: ${model}\n---\n\n${content}`;
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const frontmatter = fmMatch[1];
  const updatedFm = /^model:[ \t]*\S+[ \t]*$/m.test(frontmatter)
    ? frontmatter.replace(/^model:[ \t]*\S+[ \t]*$/m, `model: ${model}`)
    : `${frontmatter}${eol}model: ${model}`;
  return `---${eol}${updatedFm}${eol}---${content.slice(fmMatch[0].length)}`;
}

// ============================================================================
// Antigravity Installer Class
// ============================================================================

export class AntigravityInstaller {
  private projectRoot: string;
  private overwrite: boolean;
  private options: AntigravityInstallerOptions;
  private generator: PlatformConfigGenerator;

  constructor(options: AntigravityInstallerOptions) {
    this.projectRoot = options.projectRoot;
    this.overwrite = options.overwrite ?? false;
    this.options = options;
    this.generator = createPlatformConfigGenerator();
  }

  async install(): Promise<AntigravityInstallResult> {
    const pluginDir = join(this.projectRoot, ANTIGRAVITY_PLUGIN_DIR);
    const manifestPath = join(pluginDir, 'plugin.json');
    const hooksPath = join(pluginDir, 'hooks.json');
    const agentsPath = join(pluginDir, 'agents');
    const skillsPath = join(pluginDir, 'skills');

    const result: AntigravityInstallResult = {
      success: true,
      manifestInstalled: false,
      mcpConfigured: false,
      rulesInstalled: false,
      hooksConfigured: false,
      agentsInstalled: 0,
      skillsInstalled: 0,
      errors: [],
      pluginDir,
      manifestPath,
      configPath: '',
      rulesPath: '',
      hooksPath,
      agentsPath,
      skillsPath,
      components: {
        manifest: { status: 'skipped' },
        mcp: { status: 'skipped' },
        rules: { status: 'skipped' },
        hooks: { status: 'unavailable' },
        agents: { status: 'unavailable' },
        skills: { status: 'unavailable' },
      },
    };

    // 1. Plugin manifest (.agents/plugins/agentic-qe/plugin.json)
    try {
      const existed = existsSync(manifestPath);
      if (!existed || this.overwrite) {
        mkdirSync(dirname(manifestPath), { recursive: true });
        const manifestContent = buildPluginManifest();
        if (existed) {
          const changed = writeFileIfChanged(manifestPath, manifestContent);
          result.manifestInstalled = true;
          result.components.manifest.status = changed ? 'updated' : 'preserved';
        } else {
          writeFileSync(manifestPath, manifestContent);
          result.manifestInstalled = true;
          result.components.manifest.status = 'installed';
        }
      } else {
        result.components.manifest.status = 'preserved';
      }
    } catch (error) {
      this.recordComponentFailure(result, 'manifest', error);
    }

    // 2. MCP config (.agents/plugins/agentic-qe/mcp_config.json)
    try {
      const mcpConfig = this.generator.generateMcpConfig('antigravity', {
        memoryBackend: this.options.memoryBackend,
      });
      const configPath = join(this.projectRoot, mcpConfig.path);
      result.configPath = configPath;

      const configExists = existsSync(configPath);
      if (this.options.installMcp !== false && (!configExists || this.overwrite)) {
        mkdirSync(dirname(configPath), { recursive: true });
        if (configExists && this.overwrite) {
          const merged = this.mergeExistingMcpConfig(configPath, mcpConfig.content);
          writeFileSync(configPath, merged);
        } else {
          writeFileSync(configPath, mcpConfig.content);
        }
        result.mcpConfigured = true;
        result.components.mcp.status = configExists ? 'updated' : 'installed';
      } else if (this.options.installMcp !== false && configExists) {
        result.components.mcp.status = 'preserved';
      }
    } catch (error) {
      this.recordComponentFailure(result, 'mcp', error);
    }

    // 3. Behavioral rules (.agents/plugins/agentic-qe/rules/AGENTS.md)
    try {
      const rules = this.generator.generateBehavioralRules('antigravity');
      const rulesPath = join(this.projectRoot, rules.path);
      result.rulesPath = rulesPath;

      const rulesExist = existsSync(rulesPath);
      if (!rulesExist || this.overwrite) {
        mkdirSync(dirname(rulesPath), { recursive: true });
        if (rulesExist && this.overwrite) {
          const merged = this.mergeExistingRules(rulesPath, rules.content);
          writeFileSync(rulesPath, merged);
        } else {
          writeFileSync(rulesPath, rules.content);
        }
        result.rulesInstalled = true;
        result.components.rules.status = rulesExist ? 'updated' : 'installed';
      } else {
        result.components.rules.status = 'preserved';
      }
    } catch (error) {
      this.recordComponentFailure(result, 'rules', error);
    }

    // 4. Lifecycle hooks (.agents/plugins/agentic-qe/hooks.json + hooks/)
    try {
      result.components.hooks.status = this.installHooks(result);
    } catch (error) {
      this.recordComponentFailure(result, 'hooks', error);
    }

    // 5. Specialized QE agents (.agents/plugins/agentic-qe/agents/)
    try {
      const agents = this.installAgents(agentsPath);
      result.agentsInstalled = agents.count;
      result.components.agents.status = agents.status;
    } catch (error) {
      this.recordComponentFailure(result, 'agents', error);
    }

    // 6. Curated AQE workflow + core QE skills (.agents/plugins/agentic-qe/skills/)
    try {
      const skills = this.installSkills(skillsPath);
      result.skillsInstalled = skills.count;
      result.components.skills.status = skills.status;
    } catch (error) {
      this.recordComponentFailure(result, 'skills', error);
    }

    for (const component of ['hooks', 'agents', 'skills'] as const) {
      if (result.components[component].status === 'unavailable') {
        const message = `Antigravity ${component} unavailable: packaged assets could not be located`;
        result.components[component].error = message;
        result.errors.push(message);
      }
    }

    result.success = result.errors.length === 0;
    return result;
  }

  private recordComponentFailure(
    result: AntigravityInstallResult,
    component: keyof AntigravityInstallResult['components'],
    error: unknown,
  ): void {
    const message = toErrorMessage(error);
    result.components[component] = { status: 'failed', error: message };
    result.errors.push(`Antigravity ${component} installation failed: ${message}`);
  }

  private installHooks(result: AntigravityInstallResult): AntigravityComponentOutcome['status'] {
    const sourceRoot = this.resolvePackageRoot();
    if (!sourceRoot) return 'unavailable';

    const sourceConfig = join(sourceRoot, '.antigravity', 'hooks.json');
    const sourceScripts = join(sourceRoot, '.antigravity', 'hooks');
    if (!existsSync(sourceConfig) || !existsSync(sourceScripts)) return 'unavailable';

    const targetScripts = join(result.pluginDir, 'hooks');
    mkdirSync(targetScripts, { recursive: true });

    for (const file of readdirSync(sourceScripts)) {
      const source = join(sourceScripts, file);
      if (!statSync(source).isFile()) continue;
      const target = join(targetScripts, file);
      if (!existsSync(target) || this.overwrite) {
        copyFileSync(source, target);
      }
    }

    const runtimeSource = join(sourceRoot, '.claude', 'hooks', 'aqe-hook.cjs');
    const runtimeTarget = join(targetScripts, 'aqe-runtime.cjs');
    if (existsSync(runtimeSource) && (!existsSync(runtimeTarget) || this.overwrite)) {
      copyFileSync(runtimeSource, runtimeTarget);
    }

    const generated = JSON.parse(readFileSync(sourceConfig, 'utf-8')) as Record<string, unknown>;
    const targetConfig = result.hooksPath;

    if (!existsSync(targetConfig)) {
      writeFileSync(targetConfig, JSON.stringify(generated, null, 2) + '\n');
      result.hooksConfigured = true;
      return 'installed';
    }

    let merged: Record<string, unknown>;
    try {
      const existing = JSON.parse(readFileSync(targetConfig, 'utf-8')) as Record<string, unknown>;
      merged = { ...existing, ...generated };
    } catch {
      merged = generated;
    }

    const changed = writeFileIfChanged(targetConfig, JSON.stringify(merged, null, 2) + '\n');
    result.hooksConfigured = true;
    return changed ? 'updated' : 'preserved';
  }

  private installAgents(targetAgents: string): { count: number; status: AntigravityComponentOutcome['status'] } {
    const sourceRoot = this.resolvePackageRoot();
    if (!sourceRoot) return { count: 0, status: 'unavailable' };

    const agentDirs = [
      join(sourceRoot, 'assets', 'agents', 'v3'),
      join(sourceRoot, '.claude', 'agents', 'v3'),
    ].filter((dir) => existsSync(dir));
    if (agentDirs.length === 0) return { count: 0, status: 'unavailable' };

    mkdirSync(targetAgents, { recursive: true });
    let installed = 0;
    let updated = 0;

    for (const agent of ANTIGRAVITY_CORE_AGENTS) {
      const fileName = `${agent.name}.md`;
      const source = agentDirs.map((dir) => join(dir, fileName)).find((p) => existsSync(p));
      if (!source || !statSync(source).isFile()) {
        throw new Error(`Missing packaged Antigravity agent file: ${fileName}`);
      }
      const target = join(targetAgents, fileName);
      const targetExisted = existsSync(target);
      if (targetExisted && !this.overwrite) continue;

      const content = withAntigravityAgentModel(readFileSync(source, 'utf-8'), agent.model);
      if (targetExisted) {
        if (writeFileIfChanged(target, content)) updated++;
      } else {
        writeFileSync(target, content);
        installed++;
      }
    }

    const count = installed + updated;
    return {
      count,
      status: updated > 0 ? 'updated' : installed > 0 ? 'installed' : 'preserved',
    };
  }

  private installSkills(targetSkills: string): { count: number; status: AntigravityComponentOutcome['status'] } {
    const sourceRoot = this.resolvePackageRoot();
    if (!sourceRoot) return { count: 0, status: 'unavailable' };

    const workflowSkillsDir = join(sourceRoot, '.agents', 'skills');
    const coreSkillDirs = [
      join(sourceRoot, 'assets', 'skills'),
      join(sourceRoot, '.claude', 'skills'),
    ].filter((dir) => existsSync(dir));
    if (!existsSync(workflowSkillsDir) || coreSkillDirs.length === 0) {
      return { count: 0, status: 'unavailable' };
    }

    mkdirSync(targetSkills, { recursive: true });
    let installed = 0;
    let updated = 0;

    const installSkillDir = (name: string, source: string | undefined): void => {
      if (!source || !existsSync(source) || !statSync(source).isDirectory()) {
        throw new Error(`Missing packaged Antigravity skill directory: ${name}`);
      }
      const target = join(targetSkills, name);
      if (existsSync(target) && !this.overwrite) return;
      const targetExisted = existsSync(target);
      this.copyDirectory(source, target);
      if (targetExisted) updated++;
      else installed++;
    };

    for (const skill of selectCodexSkills({ includeRuflo: false })) {
      installSkillDir(skill.name, join(workflowSkillsDir, skill.name));
    }

    for (const skillName of ANTIGRAVITY_CORE_SKILLS) {
      const source = coreSkillDirs
        .map((dir) => join(dir, skillName))
        .find((p) => existsSync(p) && statSync(p).isDirectory());
      installSkillDir(skillName, source);
    }

    const count = installed + updated;
    return {
      count,
      status: updated > 0 ? 'updated' : installed > 0 ? 'installed' : 'preserved',
    };
  }

  private copyDirectory(source: string, target: string): boolean {
    let copiedAny = false;
    for (const entry of readdirSync(source)) {
      if (IGNORED_SKILL_ENTRIES.has(entry)) continue;
      const from = join(source, entry);
      const to = join(target, entry);
      if (statSync(from).isDirectory()) {
        if (this.copyDirectory(from, to)) copiedAny = true;
      } else {
        mkdirSync(target, { recursive: true });
        copyFileSync(from, to);
        copiedAny = true;
      }
    }
    return copiedAny;
  }

  private resolvePackageRoot(): string | undefined {
    const packagedRoot = findPackageRoot(import.meta.url);
    if (packagedRoot) return packagedRoot;
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(moduleDir, '..', '..'),
      join(dirname(process.argv[1] || ''), '..', '..'),
      join(this.projectRoot, 'node_modules', 'agentic-qe'),
    ];
    return candidates.find(
      (candidate) =>
        existsSync(join(candidate, '.antigravity', 'hooks.json')) ||
        existsSync(join(candidate, '.agents', 'skills')),
    );
  }

  private mergeExistingMcpConfig(configPath: string, newContent: string): string {
    try {
      const existing = JSON.parse(readFileSync(configPath, 'utf-8'));
      const incoming = JSON.parse(newContent);

      if (!existing.mcpServers || typeof existing.mcpServers !== 'object') {
        existing.mcpServers = {};
      }
      Object.assign(existing.mcpServers, incoming.mcpServers);

      return JSON.stringify(existing, null, 2) + '\n';
    } catch {
      return newContent;
    }
  }

  private mergeExistingRules(rulesPath: string, newContent: string): string {
    try {
      const existing = readFileSync(rulesPath, 'utf-8');
      if (existing.includes('Agentic QE') || existing.includes('fleet_init')) {
        return existing;
      }
      return existing.trimEnd() + '\n\n---\n\n' + newContent;
    } catch {
      return newContent;
    }
  }
}

// ============================================================================
// Factory Function
// ============================================================================

export function createAntigravityInstaller(options: AntigravityInstallerOptions): AntigravityInstaller {
  return new AntigravityInstaller(options);
}
