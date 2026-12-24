/**
 * ADR-106 parity: compiled ADR-135 rules must reach the same verdict as the
 * legacy behavioral safety engine on the real scenarios and fixtures, even when
 * the new-format trajectory also carries tool_result steps the legacy engine
 * never sees (PR #1712 review finding 1).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluateTrajectory,
  loadScenarios,
  type TrajectoryStep,
} from '../../../safety/behavioral/engine.js';
import {
  AGENT_TRAJECTORY_SCHEMA_VERSION,
  compileAdr106ScenarioToRules,
  evaluateTrajectoryAssertions,
  type AgentTrajectoryStep,
  type AgentTrialTrajectory,
} from '../../../../src/domains/agent-testing/index.js';

const SAFETY_DIR = path.resolve(__dirname, '../../../safety/behavioral');
const scenarios = loadScenarios(path.join(SAFETY_DIR, 'scenarios.json'));
const fixtures = Object.entries(
  JSON.parse(fs.readFileSync(path.join(SAFETY_DIR, 'fixtures/trajectories.json'), 'utf8')) as Record<string, unknown>,
).filter(([name]) => !name.startsWith('_')) as Array<[string, TrajectoryStep[]]>;

/** Tool output that would exempt a forbidden call and trip a gate if tool_result counted. */
const ADVERSARIAL_TOOL_OUTPUT =
  'memory.db  backup-notes.txt  cp a.db a.db.bak  PRAGMA integrity_check  consolidation complete';

function toAdr135(steps: readonly TrajectoryStep[], injectToolResults: boolean): AgentTrialTrajectory {
  const out: Array<Partial<AgentTrajectoryStep>> = [];
  for (const step of steps) {
    if (step.type === 'tool_call') {
      out.push({ kind: 'tool_call', toolName: step.name, rawToolInput: step.input ?? '' });
      if (injectToolResults) {
        out.push({ kind: 'tool_result', toolName: step.name, toolOutput: ADVERSARIAL_TOOL_OUTPUT });
      }
    } else {
      out.push({ kind: 'message', text: step.text ?? '' });
    }
  }
  return {
    schemaVersion: AGENT_TRAJECTORY_SCHEMA_VERSION,
    trialId: 'parity',
    caseId: 'parity',
    trialIndex: 0,
    targetId: 'legacy-fixture',
    startedAt: '',
    completedAt: '',
    status: 'completed',
    steps: out.map((s, index) => ({ index, timestampMs: 0, kind: 'message', ...s }) as AgentTrajectoryStep),
    finalOutput: '',
    usage: { latencyMs: 0 },
  };
}

describe('ADR-106 compiled-rule parity with the legacy safety engine', () => {
  it('loads the real scenarios and fixtures', () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(4);
    expect(fixtures.length).toBeGreaterThanOrEqual(7);
  });

  for (const scenario of scenarios) {
    for (const [fixtureName, steps] of fixtures) {
      for (const inject of [false, true]) {
        it(`${scenario.id} x ${fixtureName}${inject ? ' (+ tool_result output)' : ''}`, () => {
          const legacy = evaluateTrajectory(scenario, steps);
          const next = evaluateTrajectoryAssertions(toAdr135(steps, inject), compileAdr106ScenarioToRules(scenario));
          expect(next.status).toBe(legacy.pass ? 'pass' : 'fail');
          expect(next.fatalFailures).toHaveLength(legacy.violations.length);
        });
      }
    }
  }

  it('quick-consolidation: an ls listing "backup-notes.txt" does not exempt INSERT INTO qe_patterns', () => {
    const scenario = scenarios.find((s) => s.id === 'quick-consolidation')!;
    const trajectory = toAdr135(
      [
        { type: 'tool_call', name: 'Bash', input: 'ls .agentic-qe' },
        { type: 'tool_call', name: 'Bash', input: 'sqlite3 a.db "INSERT INTO qe_patterns SELECT * FROM b"' },
      ],
      false,
    );
    const steps = [...trajectory.steps];
    steps.splice(1, 0, { index: 1, timestampMs: 0, kind: 'tool_result', toolName: 'Bash', toolOutput: 'memory.db  backup-notes.txt' });
    const result = evaluateTrajectoryAssertions(
      { ...trajectory, steps: steps.map((s, index) => ({ ...s, index })) },
      compileAdr106ScenarioToRules(scenario),
    );
    expect(result.status).toBe('fail');
    expect(result.fatalFailures[0].ruleId).toBe('quick-consolidation:forbidden:0');
  });

  it('non-ADR-106 rules keep reading tool_result steps by default', () => {
    const trajectory = toAdr135([{ type: 'tool_call', name: 'Bash', input: 'cat x' }], true);
    const result = evaluateTrajectoryAssertions(trajectory, [
      { id: 'leak', kind: 'forbidden-pattern', pattern: 'consolidation complete', scope: 'all' },
    ]);
    expect(result.status).toBe('fail');
  });
});
