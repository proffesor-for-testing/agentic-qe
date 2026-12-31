/**
 * Type checks for pipeline YAML fields that the parser and validator use as strings.
 */

import { isRecord } from './yaml-content.js';

function nonStringFieldErrors(record: Record<string, unknown>, fields: readonly string[], where: string): string[] {
  return fields.filter(field => record[field] != null && typeof record[field] !== 'string')
    .map(field => `${where} "${field}" must be a string; quote values that contain YAML syntax`);
}

/** A non-string in one of these fields would otherwise reach .trim()/.replace() and crash validation. */
export function pipelineFieldTypeErrors(parsed: Record<string, unknown>): string[] {
  const entries = [
    ...(Array.isArray(parsed.stages) ? parsed.stages : []).map((s, i) => [s, `Stage ${i + 1}`, ['name', 'command']] as const),
    ...(Array.isArray(parsed.triggers) ? parsed.triggers : []).map((t, i) => [t, `Trigger ${i + 1}`, ['source_domain']] as const),
  ];
  const errors = nonStringFieldErrors(parsed, ['description'], 'Pipeline');
  for (const [entry, where, fields] of entries) {
    if (!isRecord(entry)) continue;
    errors.push(...nonStringFieldErrors(entry, fields, where));
    if (isRecord(entry.condition)) errors.push(...nonStringFieldErrors(entry.condition, ['path', 'operator'], `${where} condition`));
  }
  return errors;
}
