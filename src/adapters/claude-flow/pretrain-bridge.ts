/**
 * Pretrain Bridge
 * Connects AQE to Claude Flow's codebase analysis pipeline
 *
 * When Claude Flow is available:
 * - Uses 4-step pretrain pipeline for codebase understanding
 * - Transfers learned patterns
 *
 * Always:
 * - Generates basic agent configurations
 *
 * When not available:
 * - Uses AQE's built-in project analyzer
 */

import type { PretrainResult } from './types.js';
import { detectClaudeFlow, resolveCliPackage } from './detect.js';
import { rufloErrorText, stripAnsi } from './ruflo-tool.js';

const cliPkg = resolveCliPackage();
import { safeJsonParse } from '../../shared/safe-json.js';
import { toErrorMessage } from '../../shared/error-utils.js';
import { npmCliUnavailableError, shellFreeCommand } from '../../shared/npm-cli-invocation.js';

/**
 * Counts from `ruflo hooks transfer from-project` text output (3.76.0, 3.80.7):
 * `Transferred N patterns`, then table rows `Skipped (<reason>) | N`. Null when the
 * output has no `Transferred N patterns` line.
 */
export function parseTransferOutput(output: string): { transferred: number; skipped: number } | null {
  const text = stripAnsi(output);
  const transferred = /Transferred\s+(\d+)\s+patterns?/i.exec(text);
  if (!transferred) return null;
  let skipped = 0;
  for (const m of text.matchAll(/Skipped \([^)]*\)\s*\|\s*(\d+)/g)) skipped += parseInt(m[1], 10);
  return { transferred: parseInt(transferred[1], 10), skipped };
}

/**
 * Pretrain Bridge for codebase analysis
 */
export class PretrainBridge {
  private claudeFlowAvailable = false;
  private analysisCache: Map<string, PretrainResult> = new Map();

  constructor(private options: { projectRoot: string }) {}

  /**
   * Initialize the bridge
   */
  async initialize(): Promise<void> {
    this.claudeFlowAvailable = await this.checkClaudeFlow();
  }

  /**
   * Check if Claude Flow is available (no npm auto-install)
   */
  private async checkClaudeFlow(): Promise<boolean> {
    return detectClaudeFlow(this.options.projectRoot).available;
  }

  /**
   * Run pretrain analysis
   */
  async analyze(
    path?: string,
    depth: 'shallow' | 'medium' | 'deep' = 'medium'
  ): Promise<PretrainResult> {
    const targetPath = path || this.options.projectRoot;
    const cacheKey = `${targetPath}:${depth}`;

    // Check cache
    const cached = this.analysisCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    if (this.claudeFlowAvailable) {
      try {
        const { execFileSync } = await import('child_process');
        // #1530: node + npx-cli.js on Windows (npx.cmd needs a shell); `npx` elsewhere.
        const npx = shellFreeCommand('npx', ['--no-install', cliPkg, 'hooks', 'pretrain', '--path', targetPath, '--depth', depth]);
        if (!npx) throw npmCliUnavailableError('npx');
        const result = execFileSync(npx[0], npx[1],
          { encoding: 'utf-8', timeout: 120000, cwd: this.options.projectRoot }
        );

        // Try to parse JSON result
        try {
          const parsed = safeJsonParse<{ analysis?: PretrainResult['analysis']; agentConfigs?: Record<string, unknown>[] }>(result);
          const pretrainResult: PretrainResult = {
            success: true,
            repositoryPath: targetPath,
            depth,
            analysis: parsed.analysis || undefined,
            agentConfigs: parsed.agentConfigs,
          };

          this.analysisCache.set(cacheKey, pretrainResult);
          return pretrainResult;
        } catch {
          // Raw output - still successful
          return {
            success: true,
            repositoryPath: targetPath,
            depth,
          };
        }
      } catch (error) {
        // Non-critical: Claude Flow unavailable, using local analysis
        console.debug('[PretrainBridge] Claude Flow analyze failed, using local:', error instanceof Error ? error.message : error);
      }
    }

    // Local analysis using AQE project analyzer
    return this.localAnalyze(targetPath, depth);
  }

  /**
   * Generate agent configurations.
   *
   * Returns AQE's basic QE agent configs. This no longer runs
   * `ruflo hooks build-agents --format <yaml|json>` (#1455): in ruflo 3.76.0 and 3.80.7
   * `--format` is the global output format, so `--format yaml` exits 1
   * ("Must be one of: text, json, table"), and `--format json` writes
   * `./agents/*.yaml` into the project and prints a log line plus an object, never the
   * array this method returns (it returned `[]`). ruflo's own flag is `--config-format`,
   * which also writes `./agents/`.
   */
  async generateAgentConfigs(
    _format: 'yaml' | 'json' = 'yaml'
  ): Promise<Record<string, unknown>[]> {
    return this.generateLocalAgentConfigs();
  }

  /**
   * Transfer patterns from another project
   */
  async transferPatterns(
    sourcePath: string,
    minConfidence: number = 0.7
  ): Promise<{ transferred: number; skipped: number; error?: string }> {
    if (this.claudeFlowAvailable) {
      try {
        const { execFileSync } = await import('child_process');
        // #1455: `hooks transfer` only lists its subcommands (and exits 0);
        // the transfer is `hooks transfer from-project --source <path>`.
        const npx = shellFreeCommand('npx',
          ['--no-install', cliPkg, 'hooks', 'transfer', 'from-project', '--source', sourcePath, '--min-confidence', String(minConfidence)]);
        if (!npx) throw npmCliUnavailableError('npx');
        const result = execFileSync(npx[0], npx[1],
          { encoding: 'utf-8', timeout: 60000, cwd: this.options.projectRoot }
        );
        return (
          parseTransferOutput(result) ?? {
            transferred: 0,
            skipped: 0,
            error: 'ruflo exited 0 without a "Transferred N patterns" line',
          }
        );
      } catch (error) {
        // Non-critical: ruflo exits 1 when the source has no transferable patterns
        // ("No patterns found in source project") or the path is rejected; a source whose
        // patterns are all duplicates exits 0 with "Transferred 0 patterns".
        const message = rufloErrorText(error);
        console.debug('[PretrainBridge] Claude Flow transferPatterns failed:', message);
        return { transferred: 0, skipped: 0, error: message };
      }
    }

    return { transferred: 0, skipped: 0, error: 'Claude Flow not available' };
  }

  /**
   * Check if Claude Flow is available
   */
  isClaudeFlowAvailable(): boolean {
    return this.claudeFlowAvailable;
  }

  /**
   * Local analysis using file system scanning
   */
  private async localAnalyze(
    targetPath: string,
    depth: 'shallow' | 'medium' | 'deep'
  ): Promise<PretrainResult> {
    try {
      const { safeGlob: glob } = await import('../../shared/safe-glob.js');
      const { existsSync, readFileSync } = await import('fs');
      const { join } = await import('path');

      // Scan patterns based on depth
      const patterns = depth === 'shallow'
        ? ['*.ts', '*.js', '*.json']
        : depth === 'medium'
        ? ['**/*.ts', '**/*.js', '**/*.json', '**/*.py']
        : ['**/*'];

      const ignore = ['node_modules/**', 'dist/**', 'coverage/**', '.git/**'];

      const files = await glob(patterns, {
        cwd: targetPath,
        ignore,
      });

      // Detect languages
      const languages = new Set<string>();
      const frameworks = new Set<string>();

      for (const file of files.slice(0, 100)) {
        if (file.endsWith('.ts') || file.endsWith('.tsx')) languages.add('typescript');
        if (file.endsWith('.js') || file.endsWith('.jsx')) languages.add('javascript');
        if (file.endsWith('.py')) languages.add('python');
        if (file.endsWith('.go')) languages.add('go');
        if (file.endsWith('.rs')) languages.add('rust');
      }

      // Check package.json for frameworks
      const packageJsonPath = join(targetPath, 'package.json');
      if (existsSync(packageJsonPath)) {
        try {
          const pkg = safeJsonParse<{ dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>(readFileSync(packageJsonPath, 'utf-8'));
          const deps = { ...pkg.dependencies, ...pkg.devDependencies };

          if (deps.react) frameworks.add('react');
          if (deps.vue) frameworks.add('vue');
          if (deps.angular) frameworks.add('angular');
          if (deps.vitest) frameworks.add('vitest');
          if (deps.jest) frameworks.add('jest');
          if (deps.playwright) frameworks.add('playwright');
          if (deps.express) frameworks.add('express');
          if (deps.fastify) frameworks.add('fastify');
        } catch (error) {
          // Non-critical: package.json parse errors during local analysis
          console.debug('[PretrainBridge] package.json parse error:', error instanceof Error ? error.message : error);
        }
      }

      const result: PretrainResult = {
        success: true,
        repositoryPath: targetPath,
        depth,
        analysis: {
          languages: Array.from(languages),
          frameworks: Array.from(frameworks),
          patterns: [],
          complexity: files.length > 500 ? 3 : files.length > 100 ? 2 : 1,
        },
      };

      this.analysisCache.set(`${targetPath}:${depth}`, result);
      return result;
    } catch (error) {
      return {
        success: false,
        repositoryPath: targetPath,
        depth,
        error: toErrorMessage(error),
      };
    }
  }

  /**
   * Generate basic QE agent configurations
   */
  private generateLocalAgentConfigs(): Record<string, unknown>[] {
    return [
      {
        name: 'qe-test-architect',
        type: 'worker',
        capabilities: ['test-generation', 'test-design'],
        model: 'sonnet',
      },
      {
        name: 'qe-coverage-specialist',
        type: 'worker',
        capabilities: ['coverage-analysis', 'gap-detection'],
        model: 'haiku',
      },
      {
        name: 'qe-quality-gate',
        type: 'worker',
        capabilities: ['quality-assessment', 'risk-scoring'],
        model: 'sonnet',
      },
      {
        name: 'qe-security-scanner',
        type: 'worker',
        capabilities: ['security-scanning', 'vulnerability-detection'],
        model: 'opus',
      },
    ];
  }
}

/**
 * Create pretrain bridge
 */
export function createPretrainBridge(options: { projectRoot: string }): PretrainBridge {
  return new PretrainBridge(options);
}
