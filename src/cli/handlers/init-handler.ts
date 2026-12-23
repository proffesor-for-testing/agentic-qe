/**
 * Agentic QE v3 - Init Command Handler
 *
 * Handles the 'aqe init' command for system initialization.
 */

import { Command, Option } from 'commander';
import chalk from 'chalk';
import { createRequire } from 'node:module';
import { ICommandHandler, CLIContext } from './interfaces.js';
import { DomainName, ALL_DOMAINS } from '../../shared/types/index.js';
import type { WorkflowOrchestrator } from '../../coordination/workflow-orchestrator.js';
import type { ClaudeFlowSetupResult } from '../commands/claude-flow-setup.js';
import type { InitOrchestratorOptions } from '../../init/init-wizard.js';
import type { VisualAccessibilityAPI } from '../../domains/visual-accessibility/plugin.js';
import type { RequirementsValidationExtendedAPI } from '../../domains/requirements-validation/plugin.js';
import type { QEKernel } from '../../kernel/interfaces.js';
import { toErrorMessage } from '../../shared/error-utils.js';
import { resolveInitFlags } from './init-flags.js';
import { initProjectRoot, sharedRootInitError } from './init-guard.js';

// ============================================================================
// Init Handler
// ============================================================================

export class InitHandler implements ICommandHandler {
  readonly name = 'init';
  readonly description = 'Initialize the AQE v3 system';

  private cleanupAndExit: (code: number) => Promise<never>;

  /**
   * Original `process.stdout.write` captured before --json mode redirects
   * stdout to stderr. Restored at JSON-emission time. Null when not in
   * JSON mode.
   */
  private originalStdoutWrite: typeof process.stdout.write | null = null;

  constructor(cleanupAndExit: (code: number) => Promise<never>) {
    this.cleanupAndExit = cleanupAndExit;
  }

  register(program: Command, context: CLIContext): void {
    program
      .command('init')
      .description(this.description)
      .option('-d, --domains <domains>', 'Comma-separated list of domains to enable', 'all')
      .option('-m, --max-agents <number>', 'Maximum concurrent agents', '15')
      .option('--memory <backend>', 'Memory backend (sqlite|agentdb|hybrid|memory). "memory" = database-free, in-memory only.', 'hybrid')
      .option('--no-database', 'Database-free install: alias for `--memory memory`. Skips the SQLite database phase; the MCP server and later aqe commands run in-memory. .agentic-qe/ holds only config.yaml and claude-flow-integration.json, no memory.db.')
      .option('--no-statusline', 'Do not install AQE\'s Claude Code status line; remove an existing AQE-owned status line while preserving custom ones')
      .option('--lazy', 'Enable lazy loading of domains')
      .option('--wizard', 'Run interactive setup wizard')
      .option('--auto', 'Auto-configure based on project analysis')
      .option('-u, --upgrade', 'Upgrade existing installation (overwrite skills, agents, validation)')
      .option('--browser-engine', 'Install optional Vibium and browser payload (explicit download)', false)
      .option('--no-browser-engine', 'Skip optional browser setup (default)')
      .option('--minimal', 'Minimal configuration (skip optional features)')
      .option('--skip-patterns', 'Skip loading pre-trained patterns')
      .option('--skip-code-index', 'Skip code intelligence pre-scan (supported escape hatch — KG can be built later via `aqe code index`, also via env AQE_SKIP_CODE_INDEX=1)')
      .option('--json', 'Emit machine-readable JSON result on stdout (suppresses banners; phase progress goes to stderr). Used by the release-gate corpus and CI tooling. See InitJsonOutput in init-handler.ts for the schema.')
      .option('--with-n8n', 'Install n8n workflow testing agents and skills')
      .option('--with-opencode', 'Include OpenCode agent/skill provisioning')
      .option('--with-kiro', 'Include AWS Kiro IDE integration (agents, skills, hooks, steering)')
      .option('--with-copilot', 'Include GitHub Copilot MCP config and instructions')
      .option('--with-cursor', 'Include Cursor MCP config and rules')
      .option('--with-cline', 'Include Cline MCP config and custom QE mode')
      .option('--with-kilocode', 'Include Kilo Code MCP config and custom QE mode')
      .option('--with-roocode', 'Include Roo Code MCP config and custom QE mode')
      .option('--with-codex', 'Include OpenAI Codex CLI MCP, AGENTS.md, hooks, and QE skills')
      .addOption(new Option('--codex-guidance <mode>', 'Codex AGENTS.md guidance policy')
        .choices(['full', 'compact', 'none'])
        .default('full'))
      .option('--with-ruflo', 'Add optional Ruflo guidance and lifecycle hooks to the Codex setup')
      .option('--with-windsurf', 'Include Windsurf MCP config and rules')
      .option('--with-continuedev', 'Include Continue.dev MCP config and rules')
      .option('--with-antigravity', 'Include Google Antigravity workspace plugin (MCP, rules, hooks, QE skills)')
      .option('--no-mcp', 'Skip MCP server config (MCP is enabled by default). Cannot be combined with --with-mcp')
      .addOption(new Option('--with-mcp', 'Write the project .mcp.json agentic-qe entry even when the agentic-qe-fleet Claude Code plugin already provides the AQE MCP server (#922). Cannot be combined with --no-mcp')
        .conflicts('mcp'))
      .option('--with-all-platforms', 'Include all coding agent platform configurations')
      .option('--auto-migrate', 'Automatically migrate from v2 if detected')
      .option('--with-claude-flow', 'Force Claude Flow integration setup')
      .option('--skip-claude-flow', 'Skip Claude Flow integration')
      .option('--no-governance', 'Skip governance configuration (ADR-058)')
      .option('--no-claude', 'Suppress the default Claude Code surface (.claude/, .mcp.json, CLAUDE.md, governance, hooks) so --with-<platform> flags are the only install targets (#532)')
      .option('--modular', 'Use new modular init system (default for --auto)')
      .action(async (options) => {
        await this.execute(options, context);
      });
  }

  async execute(options: InitOptions, context: CLIContext): Promise<void> {
    // In --json mode we must redirect stdout BEFORE any console.log so
    // that banners printed in this function don't pollute the JSON-only
    // stdout contract. The original write fn is captured on `this` so
    // runModularInit can restore it before emitting the final JSON. See
    // InitJsonOutput for the schema.
    if (options.json === true) {
      this.originalStdoutWrite = process.stdout.write.bind(process.stdout);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stderrWrite = (process.stderr.write as any).bind(process.stderr);
      process.stdout.write = ((...args: unknown[]): boolean => {
        return stderrWrite(...args);
      }) as typeof process.stdout.write;
    }

    try {
      const projectRoot = initProjectRoot();
      // #1006 (review of #1026 N3): never initialize a store in a shared
      // temp/system dir; later commands would resolve elsewhere and ignore it.
      const sharedDirError = sharedRootInitError(projectRoot, Boolean(process.env.AQE_PROJECT_ROOT));
      if (sharedDirError) {
        console.error(chalk.red(`\n  ${sharedDirError}\n`));
        await this.cleanupAndExit(1);
        return;
      }

      // Expand --with-all-platforms into individual flags
      if (options.withAllPlatforms) {
        options.withCopilot = true;
        options.withCursor = true;
        options.withCline = true;
        options.withKilocode = true;
        options.withRoocode = true;
        options.withCodex = true;
        options.withWindsurf = true;
        options.withContinuedev = true;
        options.withAntigravity = true;
      }

      // --upgrade implies --auto (must use modular orchestrator to overwrite files)
      if (options.upgrade && !options.auto && !options.wizard) {
        options.auto = true;
      }

      // Check if wizard mode requested
      if (options.wizard || options.auto) {
        console.log(chalk.blue('\n  Agentic QE v3 Initialization\n'));

        // Use modular orchestrator for --auto or --modular
        if (options.auto || options.modular || options.browserEngine) {
          await this.runModularInit(options, context, projectRoot);
          return;
        }

        // Legacy wizard mode using InitOrchestrator
        await this.runLegacyWizard(options, context, projectRoot);
        return;
      }

      // Platform provisioning (--with-opencode, --with-n8n, --with-<editor>, ...)
      // and database-free mode (--no-database / --memory memory) are implemented
      // ONLY in the modular orchestrator. The legacy runStandardInit path neither
      // installs platform assets nor honors the in-memory backend (it boots the
      // full kernel and writes .agentic-qe/memory.db). Route to modular so these
      // flags actually take effect even without --auto.
      const platformRequested = !!(
        options.withOpencode || options.withN8n || options.withKiro ||
        options.withCopilot || options.withCursor || options.withCline ||
        options.withKilocode || options.withRoocode || options.withCodex ||
        options.withWindsurf || options.withContinuedev || options.withAntigravity || options.withAllPlatforms
      );
      const flags = resolveInitFlags(options);
      const databaseFree = flags.noDatabase || options.memory === 'memory';
      // #532: `--no-claude` (commander negatable → options.claude === false) is
      // only honored by the modular orchestrator. Route there too, or the flag
      // silently falls through to runStandardInit and installs the full Claude
      // surface it was meant to suppress.
      const noClaudeRequested = flags.noClaude;
      const noStatusLineRequested = flags.noStatusLine;

      if (options.browserEngine || options.modular || platformRequested || databaseFree || noClaudeRequested || noStatusLineRequested) {
        console.log(chalk.blue('\n  Agentic QE v3 Initialization\n'));
        await this.runModularInit(options, context, projectRoot);
        return;
      }

      // Standard init without wizard
      await this.runStandardInit(options, context);
    } catch (error) {
      console.error(chalk.red('\n  Failed to initialize:'), error);
      await this.cleanupAndExit(1);
    }
  }

  private async runModularInit(options: InitOptions, _context: CLIContext, projectRoot: string): Promise<void> {
    const isJsonMode = options.json === true;
    // #931/#935: commander maps --no-<name> to options.<name> === false.
    const flags = resolveInitFlags(options);

    // Database-free mode: `--no-database` or `--memory memory`. Skips the SQLite
    // database phase and configures any MCP server to run in-memory. Export the
    // backend env up-front so every subsystem spawned during init honors it.
    const memoryOnly = flags.noDatabase || options.memory === 'memory';
    if (memoryOnly) {
      process.env.AQE_MEMORY_BACKEND = 'memory';
      if (!isJsonMode) {
        console.log(chalk.gray('  Database-free mode: in-memory backend (no .agentic-qe/memory.db)\n'));
      }
    }

    // #532: `--no-claude` suppresses the default Claude Code surface so the
    // `--with-<platform>` flags become the only targets. Commander maps the
    // negatable flag to `options.claude === false`. Warn if it would produce an
    // empty install (no platform selected) so the user isn't surprised.
    const noClaude = flags.noClaude;
    if (noClaude) {
      const anyPlatform = Boolean(
        options.withOpencode || options.withN8n || options.withKiro ||
        options.withCopilot || options.withCursor || options.withCline ||
        options.withKilocode || options.withRoocode || options.withCodex ||
        options.withWindsurf || options.withContinuedev || options.withAntigravity || options.withAllPlatforms,
      );
      if (!anyPlatform && !isJsonMode) {
        console.log(chalk.yellow('  --no-claude set without any --with-<platform>: this install will write almost nothing.\n'));
      }
    }

    const { createModularInitOrchestrator } = await import('../../init/orchestrator.js');
    const orchestrator = createModularInitOrchestrator({
      projectRoot,
      autoMode: options.auto,
      upgrade: options.upgrade,
      minimal: options.minimal,
      browserEngine: options.browserEngine,
      skipPatterns: options.skipPatterns,
      skipCodeIndex: options.skipCodeIndex,
      withN8n: options.withN8n,
      withOpenCode: options.withOpencode,
      withKiro: options.withKiro,
      withCopilot: options.withCopilot,
      withCursor: options.withCursor,
      withCline: options.withCline,
      withKiloCode: options.withKilocode,
      withRooCode: options.withRoocode,
      withCodex: options.withCodex,
      withRuflo: options.withRuflo,
      codexGuidance: options.codexGuidance,
      withWindsurf: options.withWindsurf,
      withContinueDev: options.withContinuedev,
      withAntigravity: options.withAntigravity,
      noMcp: flags.noMcp,
      withMcp: flags.withMcp,
      noGovernance: flags.noGovernance,
      noClaude,
      noStatusLine: flags.noStatusLine,
      memoryBackend: memoryOnly ? 'memory' : undefined,
    });

    console.log(chalk.white('  Analyzing project...\n'));

    const result = await orchestrator.initialize();

    // JSON mode: emit structured output and exit. Skip Claude Flow
    // integration and human banners — those are for interactive runs.
    if (isJsonMode) {
      // Restore the real stdout captured in execute() before any banners
      // were printed.
      if (this.originalStdoutWrite) {
        process.stdout.write = this.originalStdoutWrite;
      }

      const jsonOutput: InitJsonOutput = {
        schemaVersion: 1,
        success: result.success,
        steps: result.steps.map((s) => ({
          step: s.step,
          status: s.status,
          message: s.message,
          durationMs: s.durationMs,
        })),
        summary: result.summary,
        totalDurationMs: result.totalDurationMs,
        timestamp: result.timestamp.toISOString(),
      };
      process.stdout.write(JSON.stringify(jsonOutput, null, 2) + '\n');

      // Exit non-zero if EITHER critical failure OR any step errored.
      // This is stricter than `result.success` and is the contract the
      // gate relies on.
      const anyStepErrored = result.steps.some((s) => s.status === 'error');
      await this.cleanupAndExit(result.success && !anyStepErrored ? 0 : 1);
      return;
    }

    // Display step results
    printInitSteps(result.steps);

    // Claude Flow integration (after base init)
    let cfResult: ClaudeFlowSetupResult | undefined;
    if (!options.skipClaudeFlow && (options.withClaudeFlow || result.success)) {
      try {
        const { setupClaudeFlowIntegration } = await import('../commands/claude-flow-setup.js');
        cfResult = await setupClaudeFlowIntegration({
          projectRoot,
          force: options.withClaudeFlow,
        });

        if (cfResult.available) {
          console.log(chalk.green('  * Claude Flow integration enabled'));
          if (cfResult.features.trajectories) {
            console.log(chalk.gray('    - SONA trajectory tracking'));
          }
          if (cfResult.features.modelRouting) {
            console.log(chalk.gray('    - 3-tier model routing (haiku/sonnet/opus)'));
          }
          if (cfResult.features.pretrain) {
            console.log(chalk.gray('    - Codebase pretrain analysis'));
          }
          console.log('');
        } else {
          // Show friendly message about standalone mode
          const { getClaudeFlowNotFoundMessage } = await import('../../adapters/claude-flow/detect.js');
          console.log(chalk.gray(getClaudeFlowNotFoundMessage()));
          console.log('');
        }
      } catch {
        // Claude Flow detection failed — show friendly standalone message
        const { getClaudeFlowNotFoundMessage } = await import('../../adapters/claude-flow/detect.js');
        console.log(chalk.gray(getClaudeFlowNotFoundMessage()));
        console.log('');
      }
    }

    if (result.success) {
      console.log(chalk.green('  AQE v3 initialized successfully!\n'));

      // Show summary
      console.log(chalk.blue('  Summary:'));
      console.log(chalk.gray(`    - Patterns loaded: ${result.summary.patternsLoaded}`));
      console.log(chalk.gray(`    - Skills installed: ${result.summary.skillsInstalled}`));
      console.log(chalk.gray(`    - Agents installed: ${result.summary.agentsInstalled}`));
      console.log(chalk.gray(`    - Hooks configured: ${result.summary.hooksConfigured ? 'Yes' : 'No'}`));
      console.log(chalk.gray(`    - Workers started: ${result.summary.workersStarted}`));
      console.log(chalk.gray(`    - Claude Flow: ${cfResult?.available ? 'Enabled' : 'Standalone mode'}`));
      console.log(chalk.gray(`    - Total time: ${result.totalDurationMs}ms\n`));

      console.log(chalk.white('Next steps:'));
      console.log(chalk.gray('  1. Run tests: aqe test <path>'));
      console.log(chalk.gray('  2. Check coverage: aqe coverage <path>'));
      console.log(chalk.gray('  3. Check status: aqe status'));
      if (result.summary.mcpConfigured) {
        console.log(chalk.gray('\n  MCP server configured in .mcp.json'));
        console.log(chalk.gray('    Use --no-mcp to skip MCP setup if using CLI only\n'));
      }

      printOptionalPeerHints();
    } else {
      console.log(chalk.red('  Initialization failed. Check errors above.\n'));
      await this.cleanupAndExit(1);
    }

    await this.cleanupAndExit(0);
  }

  private async runLegacyWizard(options: InitOptions, _context: CLIContext, projectRoot: string): Promise<void> {
    const flags = resolveInitFlags(options);
    const { InitOrchestrator } = await import('../../init/init-wizard.js');
    const orchestratorOptions: InitOrchestratorOptions = {
      projectRoot,
      autoMode: options.auto,
      minimal: options.minimal,
      browserEngine: options.browserEngine,
      skipPatterns: options.skipPatterns,
      withN8n: options.withN8n,
      noMcp: flags.noMcp,
      withMcp: flags.withMcp,
    };

    const orchestrator = new InitOrchestrator(orchestratorOptions);

    if (options.wizard) {
      // Show wizard steps
      console.log(chalk.white('  Setup Wizard Steps:\n'));
      const steps = orchestrator.getWizardSteps();
      for (let i = 0; i < steps.length; i++) {
        console.log(chalk.gray(`  ${i + 1}. ${steps[i].title}`));
        console.log(chalk.gray(`     ${steps[i].description}\n`));
      }
    }

    console.log(chalk.white('  Analyzing project...\n'));

    const result = await orchestrator.initialize();

    // Display step results
    printInitSteps(result.steps);

    if (result.success) {
      console.log(chalk.green('  AQE v3 initialized successfully!\n'));

      // Show summary
      console.log(chalk.blue('  Summary:'));
      console.log(chalk.gray(`    - Patterns loaded: ${result.summary.patternsLoaded}`));
      console.log(chalk.gray(`    - Hooks configured: ${result.summary.hooksConfigured ? 'Yes' : 'No'}`));
      console.log(chalk.gray(`    - Workers started: ${result.summary.workersStarted}`));
      if (result.summary.n8nInstalled) {
        console.log(chalk.gray(`    - N8n agents: ${result.summary.n8nInstalled.agents}`));
        console.log(chalk.gray(`    - N8n skills: ${result.summary.n8nInstalled.skills}`));
      }
      console.log(chalk.gray(`    - Total time: ${result.totalDurationMs}ms\n`));

      console.log(chalk.white('Next steps:'));
      console.log(chalk.gray('  1. Run tests: aqe test <path>'));
      console.log(chalk.gray('  2. Check coverage: aqe coverage <path>'));
      console.log(chalk.gray('  3. Check status: aqe status'));
      if (result.summary.mcpConfigured) {
        console.log(chalk.gray('\n  MCP server configured in .mcp.json'));
        console.log(chalk.gray('    Use --no-mcp to skip MCP setup if using CLI only\n'));
      }

      printOptionalPeerHints();
    } else {
      console.log(chalk.red('  Initialization failed. Check errors above.\n'));
      await this.cleanupAndExit(1);
    }

    await this.cleanupAndExit(0);
  }

  private async runStandardInit(options: InitOptions, context: CLIContext): Promise<void> {
    const { QEKernelImpl } = await import('../../kernel/kernel.js');
    const { CrossDomainEventRouter } = await import('../../coordination/cross-domain-router.js');
    const { DefaultProtocolExecutor } = await import('../../coordination/protocol-executor.js');
    const { WorkflowOrchestrator } = await import('../../coordination/workflow-orchestrator.js');
    const { createQueenCoordinator } = await import('../../coordination/queen-coordinator.js');

    console.log(chalk.blue('\n  Initializing Agentic QE v3...\n'));

    // Determine enabled domains
    const enabledDomains: DomainName[] =
      options.domains === 'all'
        ? [...ALL_DOMAINS]
        : options.domains.split(',').filter((d: string) => ALL_DOMAINS.includes(d as DomainName)) as DomainName[];

    console.log(chalk.gray(`  Domains: ${enabledDomains.length}`));
    console.log(chalk.gray(`  Max Agents: ${options.maxAgents}`));
    console.log(chalk.gray(`  Memory: ${options.memory}`));
    console.log(chalk.gray(`  Lazy Loading: ${options.lazy ? 'enabled' : 'disabled'}\n`));

    // Create kernel
    context.kernel = new QEKernelImpl({
      maxConcurrentAgents: parseInt(options.maxAgents, 10),
      memoryBackend: options.memory as 'sqlite' | 'agentdb' | 'hybrid',
      hnswEnabled: true,
      lazyLoading: options.lazy || false,
      enabledDomains,
      // CLI init handler — one-shot; no need for the bridge.
      enableExperienceBridge: false,
    });

    await context.kernel.initialize();
    console.log(chalk.green('  * Kernel initialized'));

    // Create cross-domain router
    context.router = new CrossDomainEventRouter(context.kernel.eventBus);
    await context.router.initialize();
    console.log(chalk.green('  * Cross-domain router initialized'));

    // Create protocol executor
    const getDomainAPI = <T>(domain: DomainName): T | undefined => {
      return context.kernel!.getDomainAPI<T>(domain);
    };
    const protocolExecutor = new DefaultProtocolExecutor(
      context.kernel.eventBus,
      context.kernel.memory,
      getDomainAPI
    );
    console.log(chalk.green('  * Protocol executor initialized'));

    // Create workflow orchestrator
    context.workflowOrchestrator = new WorkflowOrchestrator(
      context.kernel.eventBus,
      context.kernel.memory,
      context.kernel.coordinator
    );
    await context.workflowOrchestrator.initialize();

    // Register domain workflow actions (Issue #206)
    this.registerDomainWorkflowActions(context.kernel, context.workflowOrchestrator);
    console.log(chalk.green('  * Workflow orchestrator initialized'));

    // Create Queen Coordinator
    context.queen = createQueenCoordinator(
      context.kernel,
      context.router,
      protocolExecutor,
      undefined
    );
    await context.queen.initialize();
    console.log(chalk.green('  * Queen Coordinator initialized'));

    context.initialized = true;

    console.log(chalk.green('\n  AQE v3 initialized successfully!\n'));

    // Show enabled domains
    console.log(chalk.blue('  Enabled Domains:'));
    for (const domain of enabledDomains) {
      console.log(chalk.gray(`    - ${domain}`));
    }
    console.log('');

    await this.cleanupAndExit(0);
  }

  private registerDomainWorkflowActions(
    kernel: QEKernel,
    orchestrator: WorkflowOrchestrator
  ): void {
    // Register visual-accessibility domain actions
    const visualAccessibilityAPI = kernel.getDomainAPI<VisualAccessibilityAPI>('visual-accessibility');
    if (visualAccessibilityAPI?.registerWorkflowActions) {
      try {
        visualAccessibilityAPI.registerWorkflowActions(orchestrator);
      } catch (error) {
        // Log but don't fail - domain may not be enabled
        console.error(
          chalk.yellow(`  ! Could not register visual-accessibility workflow actions: ${toErrorMessage(error)}`)
        );
      }
    }

    // Register requirements-validation domain actions (QCSD Ideation Swarm)
    const requirementsValidationAPI = kernel.getDomainAPI<RequirementsValidationExtendedAPI>('requirements-validation');
    if (requirementsValidationAPI?.registerWorkflowActions) {
      try {
        requirementsValidationAPI.registerWorkflowActions(orchestrator);
      } catch (error) {
        // Log but don't fail - domain may not be enabled
        console.error(
          chalk.yellow(`  ! Could not register requirements-validation workflow actions: ${toErrorMessage(error)}`)
        );
      }
    }
  }

  getHelp(): string {
    return `
Initialize the AQE v3 system with various configuration options.

Usage:
  aqe init [options]

Options:
  -d, --domains <domains>    Comma-separated list of domains to enable (default: all)
  -m, --max-agents <number>  Maximum concurrent agents (default: 15)
  --memory <backend>         Memory backend: sqlite, agentdb, or hybrid (default: hybrid)
  --lazy                     Enable lazy loading of domains
  --wizard                   Run interactive setup wizard
  --auto                     Auto-configure based on project analysis
  -u, --upgrade              Upgrade existing installation (overwrite skills, agents, validation)
  --minimal                  Minimal configuration (skip optional features)
  --skip-patterns            Skip loading pre-trained patterns
  --browser-engine          Install optional Vibium and browser payload
  --no-browser-engine       Skip browser setup (default)
  --with-n8n                 Install n8n workflow testing agents and skills
  --with-opencode            Include OpenCode agent/skill provisioning
  --with-codex               Include OpenAI Codex hooks, instructions, skills, and MCP
  --codex-guidance <mode>    Codex AGENTS.md guidance: full, compact, or none
  --with-ruflo               Opt into Ruflo guidance and lifecycle hooks for Codex
  --auto-migrate             Automatically migrate from v2 if detected
  --with-claude-flow         Force Claude Flow integration setup
  --skip-claude-flow         Skip Claude Flow integration
  --no-mcp                   Skip MCP server config (MCP is enabled by default)
  --with-mcp                 Add the .mcp.json entry even if the agentic-qe-fleet plugin is enabled
                             (--no-mcp and --with-mcp cannot be combined)
  --no-governance            Skip governance configuration (ADR-058)
  --modular                  Use new modular init system

MCP Server:
  MCP server configuration is ENABLED BY DEFAULT. It writes .mcp.json
  at the project root so Claude Code auto-discovers the AQE MCP server.
  Use --no-mcp to skip if you only want CLI commands.
  If the agentic-qe-fleet Claude Code plugin is enabled (user, project or
  local settings), init skips the entry because the plugin already provides
  the AQE MCP server. Use --with-mcp to add the project entry anyway.

Governance:
  Governance is ENABLED BY DEFAULT. It installs .claude/guidance/ with:
  - constitution.md: 7 unbreakable QE invariants
  - shards/*.shard.md: 12 domain-specific governance rules

  Use --no-governance to skip, or set GOVERNANCE_*=false env vars for
  fine-grained control over individual gates (ContinueGate, MemoryWriteGate, etc.)

Examples:
  aqe init --auto            # Auto-configure based on project (keeps existing skills)
  aqe init --auto --with-codex --with-ruflo
                             # Codex plus optional Ruflo coordination
  aqe init --auto --upgrade  # Auto-configure AND update all skills/agents
  aqe init --upgrade         # Upgrade existing installation
  aqe init --wizard          # Run interactive wizard
  aqe init --domains test-generation,coverage-analysis
`;
  }
}

// ============================================================================
// Types
// ============================================================================

/**
 * JSON output schema emitted by `aqe init --json`. Versioned so the
 * release-gate corpus (tests/fixtures/init-corpus/) and any other
 * consumers can detect schema drift.
 *
 * Schema version 1 — added in response to issue #401 to give the
 * pre-publish gate a stable, structured contract instead of grepping
 * stdout for human banners that don't actually reflect phase success.
 *
 * IMPORTANT consumer contract: `success` here is the orchestrator's
 * success flag, which only flips to false on critical-phase failures
 * or unhandled exceptions. Non-critical phase failures (assets,
 * code-intelligence, workers, claude-md, hooks, mcp) leave `success`
 * true. Consumers MUST inspect `steps[*].status` to detect those.
 * `aqe init --json` itself enforces this stricter contract via its
 * exit code: it exits non-zero if ANY step has status === 'error',
 * not just on `success === false`.
 */
export interface InitJsonOutput {
  schemaVersion: 1;
  success: boolean;
  steps: Array<{
    step: string;
    status: 'success' | 'warning' | 'error' | 'skipped';
    message: string;
    durationMs: number;
  }>;
  summary: {
    projectAnalyzed: boolean;
    configGenerated: boolean;
    codeIntelligenceIndexed: number;
    patternsLoaded: number;
    skillsInstalled: number;
    agentsInstalled: number;
    hooksConfigured: boolean;
    mcpConfigured: boolean;
    claudeMdGenerated: boolean;
    workersStarted: number;
    n8nInstalled?: {
      agents: number;
      skills: number;
    };
    codexGuidance?: {
      policy: 'full' | 'compact' | 'none';
      ownedBytes: number;
    };
    codexComponents?: {
      hooks: { status: string; error?: string };
      skills: { status: string; error?: string };
    };
    /** #1017: pre-3.15.6 test-named skill files removed / kept by init. */
    retiredAssetsRemoved?: string[];
    retiredAssetsKept?: string[];
  };
  totalDurationMs: number;
  timestamp: string;
}

interface InitOptions {
  domains: string;
  maxAgents: string;
  memory: string;
  /** commander negatable flag: `--no-database` sets this to false. */
  database?: boolean;
  lazy?: boolean;
  wizard?: boolean;
  auto?: boolean;
  upgrade?: boolean;
  /** Explicitly install the optional browser engine and browser payload. */
  browserEngine?: boolean;
  minimal?: boolean;
  skipPatterns?: boolean;
  skipCodeIndex?: boolean;
  json?: boolean;
  withN8n?: boolean;
  withOpencode?: boolean;
  withKiro?: boolean;
  withCopilot?: boolean;
  withCursor?: boolean;
  withCline?: boolean;
  withKilocode?: boolean;
  withRoocode?: boolean;
  withCodex?: boolean;
  withRuflo?: boolean;
  codexGuidance?: 'full' | 'compact' | 'none';
  withWindsurf?: boolean;
  withContinuedev?: boolean;
  withAntigravity?: boolean;
  withAllPlatforms?: boolean;
  /** commander negatable flag: `--no-mcp` sets this to false (#931). */
  mcp?: boolean;
  /** Programmatic alias for `--no-mcp`. */
  noMcp?: boolean;
  withMcp?: boolean;
  withClaudeFlow?: boolean;
  skipClaudeFlow?: boolean;
  /** commander negatable flag: `--no-governance` sets this to false (#935). */
  governance?: boolean;
  /** Programmatic alias for `--no-governance`. */
  noGovernance?: boolean;
  /** commander negatable flag: `--no-claude` sets this to false (#532). */
  claude?: boolean;
  /** commander negatable flag: `--no-statusline` sets this to false (#591). */
  statusline?: boolean;
  modular?: boolean;
}

// ============================================================================
// Optional peer-dep hints
// ============================================================================

// Declared in package.json's peerDependenciesMeta. NOT auto-installed because
// they each pull @claude-flow/cli@3.6.x, whose internal peer mismatch creates
// ~480 packages of transitive noise and ERESOLVE warnings during npm install.
// Users opt into them only when they want the feature.
const OPTIONAL_PEERS = [
  {
    pkg: '@claude-flow/browser',
    version: '3.0.0-alpha.1',
    enables: 'browser MCP server — URL safety + PII scanning in browser flows',
  },
  {
    pkg: '@claude-flow/guidance',
    version: '3.0.0-alpha.1',
    enables: 'governance — trust accumulator, continue-gate, proof envelope',
  },
] as const;

function isPeerInstalled(pkg: string): boolean {
  const require = createRequire(import.meta.url);
  try {
    require.resolve(pkg);
    return true;
  } catch (err) {
    // ERR_PACKAGE_PATH_NOT_EXPORTED means the package IS installed but its
    // `exports` field has no CJS condition for the bare specifier — still
    // counts as installed for our purposes.
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
  }
}

interface DisplayedInitStep {
  step: string;
  status: string;
  message?: string;
  durationMs: number;
}

/**
 * Render init step results. A failed step's message is printed under it —
 * previously only the step name was shown and the CLI then said "Check errors
 * above" with no error anywhere on screen (#1173).
 */
export function formatInitStepLines(steps: readonly DisplayedInitStep[]): string[] {
  const lines: string[] = [];
  for (const step of steps) {
    const statusIcon = step.status === 'success' ? '*' : step.status === 'error' ? 'x' : '!';
    const statusColor = step.status === 'success' ? chalk.green : step.status === 'error' ? chalk.red : chalk.yellow;
    lines.push(statusColor(`  ${statusIcon} ${step.step} (${step.durationMs}ms)`));
    if (step.status === 'error' && step.message) {
      for (const line of step.message.split('\n')) {
        lines.push(chalk.red(`      ${line}`));
      }
    }
  }
  return lines;
}

function printInitSteps(steps: readonly DisplayedInitStep[]): void {
  for (const line of formatInitStepLines(steps)) {
    console.log(line);
  }
  console.log('');
}

function printOptionalPeerHints(): void {
  const missing = OPTIONAL_PEERS.filter(({ pkg }) => !isPeerInstalled(pkg));
  if (missing.length === 0) return;

  console.log(chalk.bold('\n  Optional add-ons (install only if you want the feature):'));
  for (const { pkg, version, enables } of missing) {
    console.log(`    ${chalk.gray(pkg)} ${chalk.dim('— ' + enables)}`);
    console.log(chalk.cyan(`      npm install -g ${pkg}@${version}`));
  }
  console.log('');
}

// ============================================================================
// Factory
// ============================================================================

export function createInitHandler(cleanupAndExit: (code: number) => Promise<never>): InitHandler {
  return new InitHandler(cleanupAndExit);
}
