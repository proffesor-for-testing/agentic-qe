import { RuleInconclusiveError } from './rule-validation.js';
import type { AgentTrajectoryStep, ToolOrderRule } from './types.js';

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
