/**
 * #1772: MCP `pipeline_load` (YamlPipelineLoader) keeps literal step params like the
 * CLI parser, reads YAML through the same bounded reader, and both reject list-form
 * params, collection tags and the common unquoted-value mistakes with a hint.
 */

import { describe, expect, it } from 'vitest';
import { YamlPipelineLoader } from '../../../src/coordination/yaml-pipeline-loader.js';
import { parsePipelineContent } from '../../../src/cli/utils/workflow-parser.js';

const loader = new YamlPipelineLoader();

const step = (extra: string) => `id: p
name: P
steps:
  - id: v
    name: Visual
    domain: visual-accessibility
    action: runVisualTest
${extra}`;

const stage = (extra: string) => `name: p
stages:
  - name: v
    command: aqe visual test
${extra}`;

const params = `    params:
      url: "http://x/"
      viewport:
        width: 800
        height: 600
      urls: [http://a/, http://b/]
`;

const mcpError = (yaml: string): string => {
  const result = loader.parse(yaml);
  if (result.success) throw new Error('expected the loader to reject the YAML');
  return result.error.message;
};
const cliError = (yaml: string): string => {
  const result = parsePipelineContent(yaml);
  expect(result.success).toBe(false);
  return result.errors.join('\n');
};

describe('MCP pipeline loader step params (#1772)', () => {
  it('keeps literal nested params with the same shape as the CLI parser', () => {
    const mcp = loader.parse(step(params));
    expect(mcp.success).toBe(true);
    if (!mcp.success) return;
    const cli = parsePipelineContent(stage(params));
    expect(cli.errors).toEqual([]);
    const expected = { url: 'http://x/', viewport: { width: 800, height: 600 }, urls: ['http://a/', 'http://b/'] };
    expect(mcp.value.steps[0].params).toEqual(expected);
    expect(cli.workflow!.steps[0].params).toEqual(expected);
  });

  it('leaves params unset when the step has none or an empty params key', () => {
    for (const yaml of [step(''), step('    params:\n')]) {
      const result = loader.parse(yaml);
      expect(result.success).toBe(true);
      if (result.success) expect(result.value.steps[0]).not.toHaveProperty('params');
    }
  });

  it('applies ${VAR} interpolation inside params', () => {
    const result = loader.parse(step('    params:\n      url: "${BASE}/login"\n'), { BASE: 'http://x' });
    expect(result.success && result.value.steps[0].params).toEqual({ url: 'http://x/login' });
  });

  it.each([
    ['a list', '    params: [a, b]\n', /'params' must be a mapping of names to values, not a list/],
    ['a block list', '    params:\n      - a\n      - b\n', /not a list/],
    ['a scalar', '    params: fast\n', /'params' must be a mapping of names to values$/],
  ])('rejects params written as %s over MCP', (_label, extra, message) => {
    expect(mcpError(step(extra))).toMatch(message);
  });

  it.each([
    ['a list', '    params: [a, b]\n', /Stage 1 "params" must be a mapping of names to values, not a list/],
    ['a scalar', '    params: fast\n', /Stage 1 "params" must be a mapping of names to values/],
  ])('rejects params written as %s in the CLI', (_label, extra, message) => {
    expect(cliError(stage(extra))).toMatch(message);
  });
});

describe('bounded YAML reader on the MCP path (#1772)', () => {
  it.each([
    ['nesting past the depth limit', `    params:\n      x: ${'['.repeat(30)}${']'.repeat(30)}\n`, /maximum depth/],
    ['a prototype key', '    params:\n      __proto__: { polluted: true }\n', /Unsafe YAML key: __proto__/],
    ['a prototype key behind an alias', '    params:\n      a: &k constructor\n      *k : 1\n', /Unsafe YAML key: constructor/],
    ['an unquoted {{VAR}} template', '    params:\n      url: {{BASE_URL}}/login\n', /Unquoted template value \{\{BASE_URL\}\}\/login/],
    ['an unknown alias', '    params:\n      pattern: **/*.ts\n', /Put quotes around a value that starts with "\*"/],
  ])('rejects %s', (_label, extra, message) => {
    expect(mcpError(step(extra))).toMatch(message);
  });

  it('rejects input over the line limit', () => {
    expect(mcpError(step(`    params:\n${'      # pad\n'.repeat(10_001)}`))).toMatch(/maximum allowed lines/);
  });

  it('rejects an alias expansion bomb', () => {
    const bomb = ['a: &a [x, x, x, x, x, x, x, x, x, x]'];
    for (let i = 1; i < 9; i++) {
      const prev = String.fromCharCode(96 + i);
      bomb.push(`${String.fromCharCode(97 + i)}: &${String.fromCharCode(97 + i)} [${Array(10).fill(`*${prev}`).join(', ')}]`);
    }
    expect(mcpError(`${step('')}${bomb.join('\n')}\n`)).toMatch(/Excessive alias count/);
  });

  it('merges `<<: *anchor` keys like the CLI reader', () => {
    const result = loader.parse(step('    params:\n      <<: { url: "http://x/", retries: 1 }\n      retries: 2\n'));
    expect(result.success && result.value.steps[0].params).toEqual({ url: 'http://x/', retries: 2 });
  });

  it('keeps the loader message for an empty or scalar document', () => {
    expect(mcpError('')).toMatch(/YAML must parse to an object/);
    expect(mcpError('just a string')).toMatch(/YAML must parse to an object/);
  });
});

describe('collection tags (#1772)', () => {
  it.each([
    ['!!binary', 'blob: !!binary aGVsbG8='],
    ['!!set', 'names: !!set {a, b}'],
    ['!!omap', 'ordered: !!omap [ {a: 1} ]'],
  ])('rejects %s on both paths', (tag, value) => {
    const message = new RegExp(`Unsupported YAML tag ${tag.replace(/!/g, '\\!')} at line 9`);
    expect(mcpError(step(`    params:\n      ${value}\n`))).toMatch(message);
    expect(cliError(stage(`    params:\n      a: 1\n      ${value}\n`))).toMatch(/Unsupported YAML tag/);
  });
});

describe('quoting hints (#1772)', () => {
  it('says to quote a plain value that contains ": "', () => {
    const hint = 'Hint: the value of "name" contains ": ", which YAML reads as a nested mapping. Quote the value: name: "Visual: home"';
    expect(mcpError(step('').replace('name: Visual', 'name: Visual: home'))).toContain(hint);
    expect(cliError(stage('').replace('name: v', 'name: Visual: home'))).toContain(hint);
  });

  it.each(['*/15 * * * *', '* * * * *'])('says to quote a cron schedule %j that starts with "*"', (cron) => {
    const message = cliError(`name: p\nschedule: ${cron}\nstages:\n  - command: aqe test execute\n`);
    expect(message).toMatch(/line 2/);
    expect(message).toContain(`Hint: YAML reads a cron schedule that starts with "*" as an alias. Quote the value: schedule: "${cron}"`);
  });

  it('quotes a value that already contains double quotes correctly', () => {
    expect(mcpError(step('    params:\n      note: say "hi": now\n')))
      .toContain('Quote the value: note: "say \\"hi\\": now"');
  });

  it('adds no hint to unrelated syntax errors', () => {
    expect(mcpError(step('    params: {a: 1\n'))).not.toContain('Hint:');
  });
});
