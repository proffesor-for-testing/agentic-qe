/**
 * Agentic QE v3 — final-output attribution for imported trials (ADR-135, #1731)
 *
 * An imported trace has no separate "agent reply" field, so the reply has to
 * be attributed from the message steps. Only the terminal message step counts,
 * and only when it is unambiguously the assistant's. A user follow-up, a system
 * message or a roleless message at the end is not the agent's answer, and an
 * earlier assistant turn is not recycled in its place: the reply is recorded as
 * absent, with a reason, and response-dependent checks abstain.
 *
 * @module domains/agent-testing/final-output-evidence
 */

import { RuleInconclusiveError } from './rule-validation.js';
import type { AgentTrajectoryStep, AgentTrialTrajectory, FinalOutputEvidence } from './types.js';

export interface ResolvedFinalOutput {
  readonly finalOutput: string;
  readonly evidence: FinalOutputEvidence;
}

function absent(reason: string): ResolvedFinalOutput {
  return { finalOutput: '', evidence: { source: 'absent', reason } };
}

/**
 * Resolves the reply of an imported trial. An explicit value (including `''`)
 * is authoritative. Otherwise the terminal message step must be an assistant
 * turn with content, and must not share its start time with another message
 * step that would make the order ambiguous. Steps must be in trial order.
 */
export function resolveImportedFinalOutput(
  steps: readonly AgentTrajectoryStep[],
  explicit: string | undefined,
): ResolvedFinalOutput {
  if (typeof explicit === 'string') return { finalOutput: explicit, evidence: { source: 'explicit' } };

  const messages = steps.filter((s) => s.kind === 'message');
  const terminal = messages[messages.length - 1];
  if (!terminal) return absent('no message steps in the trace');
  if (terminal.role !== 'assistant') {
    return absent(`terminal message (step ${terminal.index}) has role "${terminal.role ?? 'unknown'}", not assistant`);
  }
  if (typeof terminal.text !== 'string') {
    return absent(`terminal assistant message (step ${terminal.index}) has no content`);
  }
  const tied = messages.filter(
    (s) => s !== terminal && s.timestampMs === terminal.timestampMs && (s.role !== 'assistant' || s.text !== terminal.text),
  );
  if (tied.length > 0) {
    return absent(
      `terminal message order is ambiguous: steps ${[terminal, ...tied].map((s) => s.index).join(', ')} start at the same time`,
    );
  }
  return { finalOutput: terminal.text, evidence: { source: 'assistant-turn', stepIndex: terminal.index } };
}

/**
 * Returns the trial's reply for a response-dependent assertion, or throws
 * `RuleInconclusiveError` when no reply could be attributed, so the engine
 * records the rule as inconclusive rather than scoring an empty answer.
 * Trajectories without evidence metadata (adapter-supplied output) are trusted.
 */
export function requireFinalOutput(trajectory: AgentTrialTrajectory): string {
  const evidence = trajectory.finalOutputEvidence;
  if (evidence?.source === 'absent') {
    throw new RuleInconclusiveError(`No attributable final output: ${evidence.reason ?? 'reply missing from trace'}`);
  }
  return trajectory.finalOutput;
}
