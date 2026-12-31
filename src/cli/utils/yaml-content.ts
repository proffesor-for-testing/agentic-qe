/**
 * Bounded YAML reader shared by the pipeline and CI config parsers.
 */

import { isCollection, isMap, isScalar, LineCounter, parseDocument, visit } from 'yaml';

const YAML_MAX_LINES = 10000;
const YAML_MAX_LINE_LENGTH = 10000;
const YAML_MAX_DEPTH = 20;
const UNSAFE_YAML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** Parse a YAML mapping within fixed input bounds; reject unsafe keys and expanded aliases too. */
export function parseYAMLContent(content: string): Record<string, unknown> {
  const lines = content.split('\n');
  if (lines.length > YAML_MAX_LINES) throw new Error(`YAML exceeds maximum allowed lines (${YAML_MAX_LINES})`);
  if (lines.some(line => line.length > YAML_MAX_LINE_LENGTH)) {
    throw new Error(`YAML exceeds maximum line length (${YAML_MAX_LINE_LENGTH})`);
  }
  const lineCounter = new LineCounter();
  const document = parseDocument(content, { merge: true, lineCounter });
  // An unquoted `{{VAR}}` parses as a flow map whose only key is another flow map with no value.
  const templates: string[] = [];
  visit(document, {
    Pair: (_key, pair, ancestry) => {
      const parent = ancestry[ancestry.length - 1];
      if (!isMap(parent) || !parent.flow || !isMap(pair.key) || !pair.key.flow || pair.value !== null || !parent.range) return;
      // Include text glued to the template (`{{BASE_URL}}/login`) so the hint quotes the whole value.
      const glued = /^[^\s,\]#]*/.exec(content.slice(parent.range[1]))?.[0] ?? '';
      let text = content.slice(parent.range[0], parent.range[1]).trim() + glued;
      const count = (c: string) => text.split(c).length;
      while (count('}') > count('{')) text = text.slice(0, -1);
      const { line, col } = lineCounter.linePos(parent.range[0]);
      templates.push(`Unquoted template value ${text} at line ${line}, column ${col}. Quote template values: "${text}"`);
    },
  });
  if (templates.length > 0) throw new Error([...new Set(templates)].join('; '));
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) throw problem;
  const anchors = new Set<string>();
  visit(document, {
    Value: (_key, node, ancestry) => {
      if (isCollection(node) && ancestry.filter(isCollection).length >= YAML_MAX_DEPTH) {
        throw new Error(`YAML exceeds maximum depth (${YAML_MAX_DEPTH})`);
      }
      if (node.anchor) anchors.add(node.anchor);
    },
    Pair: (_key, { key }) => {
      if (isScalar(key) && UNSAFE_YAML_KEYS.has(String(key.value))) throw new Error(`Unsafe YAML key: ${key.value}`);
    },
    Alias: (_key, { source }) => {
      if (!anchors.has(source)) {
        throw new Error(`Unknown YAML alias "*${source}". Put quotes around a value that starts with "*"`);
      }
    },
  });
  const parsed: unknown = document.contents === null ? {} : document.toJS({ maxAliasCount: 100 });
  // Alias references may add nesting, cycles or keys that the syntax tree does not show.
  function checkExpanded(value: unknown, depth: number, ancestors: Set<object>): void {
    if (value === null || typeof value !== 'object') return;
    if (depth > YAML_MAX_DEPTH) throw new Error(`YAML exceeds maximum depth (${YAML_MAX_DEPTH})`);
    if (ancestors.has(value)) throw new Error('Cyclic YAML aliases are not supported');
    ancestors.add(value);
    for (const [key, child] of Object.entries(value)) {
      if (UNSAFE_YAML_KEYS.has(key)) throw new Error(`Unsafe YAML key: ${key}`);
      checkExpanded(child, depth + 1, ancestors);
    }
    ancestors.delete(value);
  }
  checkExpanded(parsed, 0, new Set());
  if (!isRecord(parsed)) throw new Error('YAML content must be a mapping');
  return parsed;
}
