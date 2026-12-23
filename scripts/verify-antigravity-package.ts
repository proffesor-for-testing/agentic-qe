#!/usr/bin/env node
/** Verify the actual npm tarball surface used by Google Antigravity installations. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ANTIGRAVITY_CORE_AGENTS,
  ANTIGRAVITY_CORE_SKILLS,
} from '../src/init/antigravity-installer.js';
import { selectCodexSkills } from '../src/init/codex-skill-manifest.js';
import { createPlatformConfigGenerator } from '../src/init/platform-config-generator.js';
import { extractGuidanceToolNames, extractRegisteredToolNames } from './verify-codex-package.js';

interface PackFile { path: string }
interface PackResult { files: PackFile[] }

export interface AntigravityPackageVerification {
  errors: string[];
  checkedFiles: number;
  guidanceTools: string[];
}

const REQUIRED_HOOK_ASSETS = [
  '.antigravity/hooks.json',
  '.antigravity/hooks/aqe-antigravity-hook.cjs',
  '.claude/hooks/aqe-hook.cjs',
] as const;

export function verifyAntigravityPackage(
  repoRoot: string,
  packedFiles: readonly string[],
): AntigravityPackageVerification {
  const errors: string[] = [];
  const files = new Set(packedFiles);
  const skills = selectCodexSkills({ includeRuflo: false });

  for (const skill of skills) {
    const required = `.agents/skills/${skill.name}/SKILL.md`;
    if (!files.has(required)) {
      errors.push(`missing curated Antigravity skill asset: ${required}`);
    }
  }

  for (const skillName of ANTIGRAVITY_CORE_SKILLS) {
    const required = `assets/skills/${skillName}/SKILL.md`;
    if (!files.has(required)) {
      errors.push(`missing core Antigravity QE skill asset: ${required}`);
    }
  }

  for (const agent of ANTIGRAVITY_CORE_AGENTS) {
    const required = `assets/agents/v3/${agent.name}.md`;
    if (!files.has(required)) {
      errors.push(`missing core Antigravity QE agent asset: ${required}`);
    }
  }

  for (const file of REQUIRED_HOOK_ASSETS) {
    if (!files.has(file)) {
      errors.push(`missing Antigravity hook asset: ${file}`);
    }
  }

  const guidance = createPlatformConfigGenerator().generateBehavioralRules('antigravity').content;
  const guidanceTools = extractGuidanceToolNames(guidance);
  const protocolSource = readFileSync(join(repoRoot, 'src/mcp/protocol-server.ts'), 'utf8');
  const registeredTools = extractRegisteredToolNames(protocolSource);
  for (const tool of guidanceTools) {
    if (!registeredTools.has(tool)) {
      errors.push(`Antigravity rules name unregistered MCP tool: ${tool}`);
    }
  }

  return { errors, checkedFiles: files.size, guidanceTools };
}

function main(): void {
  const repoRoot = process.cwd();
  const output = execFileSync(
    'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
  );
  const packed = JSON.parse(output) as PackResult[];
  const files = packed[0]?.files.map((file) => file.path) ?? [];
  const result = verifyAntigravityPackage(repoRoot, files);

  for (const error of result.errors) console.error(`FAIL: ${error}`);
  console.log(
    `Checked ${result.checkedFiles} packed files, `
    + `${selectCodexSkills({ includeRuflo: false }).length} workflow skills, `
    + `${ANTIGRAVITY_CORE_SKILLS.length} core QE skills, `
    + `${ANTIGRAVITY_CORE_AGENTS.length} core QE agents, `
    + `${REQUIRED_HOOK_ASSETS.length} hook assets, and ${result.guidanceTools.length} guidance tools.`,
  );
  process.exitCode = result.errors.length > 0 ? 1 : 0;
}

if (process.argv[1]?.endsWith('verify-antigravity-package.ts')) main();
