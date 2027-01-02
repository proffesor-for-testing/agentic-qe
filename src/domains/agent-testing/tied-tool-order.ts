import { RuleInconclusiveError } from './rule-validation.js';
import type { AgentTrajectoryStep, NoLoopsRule, ToolOrderRule } from './types.js';

type Counts = Map<string, number>;

/** Each tied start is a multiset. Do not enumerate its permutations or use display order. */
export function matchesTiedToolOrder(calls: readonly AgentTrajectoryStep[], rule: ToolOrderRule): boolean {
  const groups: Counts[] = [];
  let group: Counts = new Map();
  for (const [i, call] of calls.entries()) {
    if (call.startOrderGroup === undefined || call.startOrderGroup !== calls[i - 1]?.startOrderGroup) {
      group = new Map();
    }
    const name = call.toolName!;
    group.set(name, (group.get(name) ?? 0) + 1);
    groups.push(group);
  }

  const match = rule.mode === 'strict' && rule.sequence.length > 1
    ? contiguousMatch(groups, rule.sequence)
    : subsequenceMatch(groups, rule.sequence);
  if (match === undefined) {
    throw new RuleInconclusiveError('Tool calls share a start time without reliable step order');
  }
  return match;
}

function subsequenceMatch(groups: Counts[], sequence: readonly string[]): boolean | undefined {
  let least = 0;
  let most = 0;
  for (const group of new Set(groups)) {
    // Worst case: every other name precedes the next required one. Only its run is guaranteed.
    const next = sequence[least];
    const end = least + (group.get(next) ?? 0);
    while (least < end && sequence[least] === next) least++;
    if (least === sequence.length) return true;

    // Best case: consume the longest available prefix in exactly the requested order.
    while (most < sequence.length && group.has(sequence[most])) {
      const name = sequence[most++];
      const remaining = group.get(name)! - 1;
      if (remaining) group.set(name, remaining);
      else group.delete(name);
    }
  }
  return most === sequence.length ? undefined : false;
}

function contiguousMatch(groups: Counts[], sequence: readonly string[]): boolean | undefined {
  let possible = false;
  for (let start = 0; start <= groups.length - sequence.length; start++) {
    let fixed = true;
    const used: Counts = new Map();
    const fits = sequence.every((name, offset) => {
      const i = start + offset;
      const group = groups[i];
      if (group !== groups[i - 1]) used.clear();
      if (group.size > 1) fixed = false;
      const count = (used.get(name) ?? 0) + 1;
      used.set(name, count);
      return count <= (group.get(name) ?? 0);
    });
    if (fits && fixed) return true;
    if (fits) possible = true;
  }
  // Conservative when every ordering matches but the matching window can move.
  return possible ? undefined : false;
}

function groupEnd(steps: readonly AgentTrajectoryStep[], start: number): number {
  const group = steps[start].startOrderGroup;
  let end = start + 1;
  while (group !== undefined && end < steps.length && steps[end].startOrderGroup === group) end++;
  return end;
}

/**
 * The first precedent exempts every later group. Only its own group can be ambiguous.
 * Yield null for a certain violation when we cannot identify the offending step.
 */
export function* unprecededGates(
  steps: readonly AgentTrajectoryStep[],
  isGate: (step: AgentTrajectoryStep, i: number) => boolean,
  isPrecedent: (i: number) => boolean,
): Generator<AgentTrajectoryStep | null> {
  let failed = false;
  for (let i = 0; i < steps.length;) {
    const end = groupEnd(steps, i);
    const gates: AgentTrajectoryStep[] = [];
    const gatedPrecedents: AgentTrajectoryStep[] = [];
    let freePrecedent = false;
    for (; i < end; i++) {
      const step = steps[i];
      const gate = isGate(step, i);
      if (gate) gates.push(step);
      if (isPrecedent(i)) {
        if (gate) gatedPrecedents.push(step);
        else freePrecedent = true;
      }
    }
    if (freePrecedent) {
      if (gates.length && !failed) {
        throw new RuleInconclusiveError('Gate and precedent share a start time without reliable step order');
      }
      return;
    }
    if (gatedPrecedents.length) {
      // Whichever precedent comes first violates the rule itself.
      yield gatedPrecedents.length === 1 ? gatedPrecedents[0] : null;
      return;
    }
    if (gates.length) failed = true;
    yield* gates;
  }
}

/** Check both extremes without choosing an order for calls sharing a start. */
export function tiedLoopFailure(
  calls: readonly AgentTrajectoryStep[],
  rule: NoLoopsRule,
  signature: (step: AgentTrajectoryStep, index: number) => string,
): string | undefined {
  const limit = Math.floor(rule.maxConsecutiveRepeats ?? 2);
  const totals: Counts = new Map();
  let longest: Counts = new Map();
  let shortest: Counts = new Map();
  let possibleLoop = false;

  for (let start = 0; start < calls.length;) {
    const end = groupEnd(calls, start);
    const counts: Counts = new Map();
    for (let i = start; i < end; i++) {
      const sig = signature(calls[i], i);
      const total = (totals.get(sig) ?? 0) + 1;
      totals.set(sig, total);
      if (rule.maxTotalRepeats !== undefined && total > rule.maxTotalRepeats) {
        return `Tool "${calls[i].toolName}" invoked with identical args ${total} times (limit ${rule.maxTotalRepeats})`;
      }
      counts.set(sig, (counts.get(sig) ?? 0) + 1);
    }

    const nextLongest: Counts = new Map();
    const nextShortest: Counts = new Map();
    for (const [sig, count] of counts) {
      // Put all copies first to maximize the run across this boundary. Only a
      // single-signature group can carry that entire run to the next boundary.
      const joined = (longest.get(sig) ?? 0) + count;
      if (joined > limit) possibleLoop = true;
      const others = end - start - count;
      nextLongest.set(sig, others ? count : joined);

      // For a passing order each other call can close one run of up to 'limit'
      // copies. Any excess must trail the group. This bound is tight: moving
      // surplus copies into free gaps can only split runs of other signatures.
      const needed = (shortest.get(sig) ?? 0) + count;
      const tail = others ? Math.max(0, needed - others * limit) : needed;
      if (tail > limit) return `No possible tool order avoids a consecutive tool loop (limit ${limit})`;
      if (tail > 0) nextShortest.set(sig, tail);
    }
    shortest = nextShortest;
    longest = nextLongest;
    start = end;
  }
  if (possibleLoop) {
    throw new RuleInconclusiveError('Tool loop depends on calls sharing a start time without reliable step order');
  }
  return undefined;
}
