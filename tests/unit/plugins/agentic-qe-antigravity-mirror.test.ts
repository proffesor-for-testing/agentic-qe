/**
 * PR #1635 review — copy-drift guard for the hand-maintained
 * `plugins/agentic-qe-antigravity` bundle.
 *
 * The bundle is a copy of other shipped trees with exactly one intended
 * difference (the agent `model:` tier). Any other divergence is drift:
 *   - skills/**                  == plugins/agentic-qe-fleet/skills/** (byte-equal)
 *   - agents/*.md                == plugins/agentic-qe-fleet/agents/*.md except `model:`
 *                                   (opus -> pro, sonnet -> flash)
 *   - hooks/aqe-runtime.cjs      == .claude/hooks/aqe-hook.cjs
 *   - hooks/aqe-antigravity-hook.cjs == .antigravity/hooks/aqe-antigravity-hook.cjs
 *   - hooks.json                 == .antigravity/hooks.json
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../..');
const AGY = join(ROOT, 'plugins/agentic-qe-antigravity');
const FLEET = join(ROOT, 'plugins/agentic-qe-fleet');

/** Fleet (Claude) model tier -> Antigravity model tier. */
const ANTIGRAVITY_MODEL_MAP: Record<string, string> = { opus: 'pro', sonnet: 'flash' };

const MODEL_LINE = /^model:[ \t]*(\S+)[ \t]*$/m;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const read = (p: string): string => readFileSync(p, 'utf8');

describe('plugins/agentic-qe-antigravity copy-drift guard', () => {
  it('skills/ is byte-identical to plugins/agentic-qe-fleet/skills/', () => {
    const agyFiles = walk(join(AGY, 'skills')).map((f) => relative(join(AGY, 'skills'), f)).sort();
    const fleetFiles = walk(join(FLEET, 'skills')).map((f) => relative(join(FLEET, 'skills'), f)).sort();
    expect(agyFiles).toEqual(fleetFiles);
    const drifted = agyFiles.filter(
      (f) => !readFileSync(join(AGY, 'skills', f)).equals(readFileSync(join(FLEET, 'skills', f))),
    );
    expect(drifted).toEqual([]);
  });

  it('agents/ match the fleet agents except for the mapped `model:` line', () => {
    const agyAgents = readdirSync(join(AGY, 'agents')).filter((f) => f.endsWith('.md')).sort();
    const fleetAgents = readdirSync(join(FLEET, 'agents')).filter((f) => f.endsWith('.md')).sort();
    expect(agyAgents).toEqual(fleetAgents);
    expect(agyAgents.length).toBeGreaterThan(0);

    for (const file of agyAgents) {
      const fleet = read(join(FLEET, 'agents', file));
      const agy = read(join(AGY, 'agents', file));

      const fleetModel = fleet.match(MODEL_LINE)?.[1];
      const agyModel = agy.match(MODEL_LINE)?.[1];
      expect(fleetModel, `${file}: fleet model`).toBeDefined();
      expect(ANTIGRAVITY_MODEL_MAP[fleetModel as string], `${file}: unmapped fleet model ${fleetModel}`).toBeDefined();
      expect(agyModel, `${file}: model tier`).toBe(ANTIGRAVITY_MODEL_MAP[fleetModel as string]);

      const expected = fleet.replace(MODEL_LINE, `model: ${ANTIGRAVITY_MODEL_MAP[fleetModel as string]}`);
      expect(agy, `${file} drifted from plugins/agentic-qe-fleet/agents/${file}`).toBe(expected);
    }
  });

  it.each([
    ['hooks/aqe-runtime.cjs', '.claude/hooks/aqe-hook.cjs'],
    ['hooks/aqe-antigravity-hook.cjs', '.antigravity/hooks/aqe-antigravity-hook.cjs'],
    ['hooks.json', '.antigravity/hooks.json'],
  ])('%s is byte-identical to %s', (copy, source) => {
    expect(existsSync(join(AGY, copy))).toBe(true);
    expect(readFileSync(join(AGY, copy)).equals(readFileSync(join(ROOT, source)))).toBe(true);
  });

  it('mcp_config.json roots the global plugin MCP server in ${PLUGIN_DATA} instead of read-only PLUGIN_ROOT', () => {
    const mcp = JSON.parse(read(join(AGY, 'mcp_config.json'))) as {
      mcpServers?: { 'agentic-qe'?: { cwd?: string; env?: Record<string, string> } };
    };
    const server = mcp.mcpServers?.['agentic-qe'];
    expect(server?.cwd).toBe('${PLUGIN_DATA}');
    expect(server?.env?.AQE_PROJECT_ROOT).toBe('${PLUGIN_DATA}');
    expect(server?.env?.AQE_MEMORY_PATH).toBe('${PLUGIN_DATA}/.agentic-qe/memory.db');
  });
});
