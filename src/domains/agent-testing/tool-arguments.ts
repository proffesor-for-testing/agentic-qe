import type { AgentTrajectoryStep } from './types.js';

// Compare the decimal digits and scale, so 1.0 and 1e0 survive a JSON round
// trip but a rounded integer or a decimal that underflows to zero does not.
function decimalKey(text: string): string {
  const [mantissa, exponent = '0'] = text.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = (whole.replace(/^-/, '') + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const significant = digits.slice(0, end);
  const scale = Number(exponent) - fraction.length + digits.length - significant.length;
  return (text.startsWith('-') ? '-' : '') + significant + 'e' + scale;
}

/**
 * Deepest container nesting a raw JSON tool input may have and still be
 * compared structurally. Deeper inputs stay opaque, so the verdict does not
 * depend on the host's stack size. Real tool arguments nest a few levels.
 */
export const MAX_TOOL_ARGUMENT_DEPTH = 256;

const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;

function exceedsDepth(structure: string, limit: number): boolean {
  let depth = 0;
  for (let i = 0; i < structure.length; i++) {
    const c = structure.charCodeAt(i);
    if (c === 123 || c === 91) {
      if (++depth > limit) return true;
    } else if (c === 125 || c === 93) {
      depth--;
    }
  }
  return false;
}

/**
 * Only JSON objects have structured tool-argument semantics. Keep other
 * inputs opaque, including objects that JSON.parse would silently change.
 * Node 22 provides the original numeric token to the reviver.
 */
export function parseToolObject(raw: string): Record<string, unknown> | undefined {
  if (!raw.trimStart().startsWith('{')) return undefined;
  // Strings can hold any character, so measure structure outside them.
  const structure = raw.replace(JSON_STRING, '');
  if (exceedsDepth(structure, MAX_TOOL_ARGUMENT_DEPTH)) return undefined;
  let members = 0;
  let lossy = false;
  try {
    const parsed = JSON.parse(raw, (_key, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number') {
        const source = context?.source;
        const printed = String(value);
        if (!source || !Number.isFinite(value) || (source !== printed && decimalKey(source) !== decimalKey(printed))) {
          lossy = true;
        }
      } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        members += Object.keys(value).length;
      }
      return value;
    });
    if (lossy) return undefined;
    // In valid JSON each colon outside strings introduces one member. Fewer
    // surviving keys means duplicate names, including escaped or nested ones.
    const separators = structure.split(':').length - 1;
    return members === separators ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function spanArguments(step: AgentTrajectoryStep): string | undefined {
  const value = step.otelAttributes?.['gen_ai.tool.call.arguments'];
  return typeof value === 'string' ? value : undefined;
}

interface ResolvedToolInput {
  readonly toolName: string | undefined;
  readonly toolArgs: AgentTrajectoryStep['toolArgs'];
  /** Text the arguments were read from, if any. */
  readonly source: string | undefined;
  readonly args: Readonly<Record<string, unknown>> | undefined;
  identity?: string;
}

// Steps are read many times per evaluation (text rules, argMatchers, loops).
// Entries are checked against the step's current fields before reuse.
const resolved = new WeakMap<AgentTrajectoryStep, ResolvedToolInput>();

/**
 * Mirror span export precedence: raw text, structured arguments, then any
 * carried span attribute. When `previous` was read from byte-for-byte the same
 * text, its parse is reused instead of parsing again.
 */
function resolveToolInput(step: AgentTrajectoryStep, previous?: AgentTrajectoryStep): ResolvedToolInput {
  const source = step.rawToolInput ?? (step.toolArgs ? undefined : spanArguments(step));
  const hit = resolved.get(step);
  if (hit && hit.source === source && hit.toolArgs === step.toolArgs && hit.toolName === step.toolName) return hit;
  const prior = previous === undefined ? undefined : resolved.get(previous);
  const same = prior !== undefined && source !== undefined && prior.source === source;
  const entry: ResolvedToolInput = {
    toolName: step.toolName,
    toolArgs: step.toolArgs,
    source,
    args: same ? prior.args : source === undefined ? step.toolArgs : parseToolObject(source),
    ...(same && prior.toolName === step.toolName && prior.identity !== undefined ? { identity: prior.identity } : {}),
  };
  resolved.set(step, entry);
  return entry;
}

/**
 * Structured arguments as every rule sees them, on the direct path and on OTel
 * replay alike. Raw text that is not a JSON object has no arguments.
 */
export function toolArgumentsOf(step: AgentTrajectoryStep): Readonly<Record<string, unknown>> | undefined {
  return resolveToolInput(step).args;
}

/**
 * Tool input as text rules see it. Span-only arguments read the way OTel
 * replay reads them: normalized unless they carry `aqe.tool.raw_input`.
 */
export function toolInputText(step: AgentTrajectoryStep, format: (args: Readonly<Record<string, unknown>>) => string): string {
  if (step.rawToolInput !== undefined) return step.rawToolInput;
  if (step.toolArgs) return format(step.toolArgs);
  const span = spanArguments(step);
  if (span === undefined) return '';
  const args = toolArgumentsOf(step);
  return args && step.otelAttributes?.['aqe.tool.raw_input'] !== true ? format(args) : span;
}

/**
 * Structured inputs must be JSON-compatible objects. Keys are compared by code
 * unit. Top-level arrays and scalars are opaque.
 */
export function toolCallIdentity(step: AgentTrajectoryStep, previous?: AgentTrajectoryStep): string {
  const entry = resolveToolInput(step, previous);
  if (entry.identity !== undefined) return entry.identity;
  const args = entry.source === undefined ? step.toolArgs ?? {} : entry.args;
  // Keep literal text distinct from objects. Sort only object keys, leaving
  // array positions, string contents and the original diagnostic data intact.
  entry.identity = JSON.stringify([step.toolName, args ?? entry.source], (_key, value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value,
  );
  return entry.identity;
}
