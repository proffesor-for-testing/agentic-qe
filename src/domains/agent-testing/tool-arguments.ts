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
 * Only JSON objects have structured tool-argument semantics. Keep other
 * inputs opaque, including objects that JSON.parse would silently change.
 * Node 22 provides the original numeric token to the reviver.
 */
export function parseToolObject(raw: string): Record<string, unknown> | undefined {
  if (!raw.trimStart().startsWith('{')) return undefined;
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
    const separators = raw.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
    return members === separators ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Mirror span export precedence: raw text, structured arguments, then any
 * carried span attribute. Structured inputs must be JSON-compatible objects.
 * Keys are compared by code unit. Top-level arrays and scalars are opaque.
 */
export function toolCallIdentity(step: AgentTrajectoryStep): string {
  const input = step.rawToolInput ?? (step.toolArgs ? undefined : step.otelAttributes?.['gen_ai.tool.call.arguments']);
  const raw = typeof input === 'string' ? input : undefined;
  const args = raw === undefined ? step.toolArgs ?? {} : parseToolObject(raw);
  // Keep literal text distinct from objects. Sort only object keys, leaving
  // array positions, string contents and the original diagnostic data intact.
  return JSON.stringify([step.toolName, args ?? raw], (_key, value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value,
  );
}
