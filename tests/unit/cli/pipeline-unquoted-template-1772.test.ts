/**
 * #1772 follow-up: since the strict YAML reader (#1767), an unquoted `{{VAR}}`
 * parses as a flow map. It must be reported with its position and a hint,
 * never crash validation or pass silently as an object.
 */

import { describe, expect, it } from 'vitest';
import { parseCIConfigContent } from '../../../src/cli/utils/ci-config.js';
import { parsePipelineContent, validatePipeline } from '../../../src/cli/utils/workflow-parser.js';

const stage = (extra: string) => `name: p
stages:
  - name: a
    command: aqe visual test
${extra}`;

const errorsOf = (yaml: string) => {
  const result = parsePipelineContent(yaml);
  expect(result.success).toBe(false);
  return result.errors;
};

describe('unquoted template values in pipeline YAML (#1772)', () => {
  it.each([
    ['a whole-value command', 'name: p\nstages:\n  - name: a\n    command: {{CMD}}\n',
      'Unquoted template value {{CMD}} at line 4, column 14. Quote template values: "{{CMD}}"'],
    ['a description', 'name: p\ndescription: {{VAR}}\nstages:\n  - name: a\n    command: aqe test execute\n',
      'Unquoted template value {{VAR}} at line 2, column 14. Quote template values: "{{VAR}}"'],
    ['a value inside a flow mapping', stage('    params: { p: {{VAR}} }\n'),
      'Unquoted template value {{VAR}} at line 5, column 18. Quote template values: "{{VAR}}"'],
    ['a template followed by more text, quoting the whole value', stage('    params:\n      url: {{BASE_URL}}/login\n'),
      'Unquoted template value {{BASE_URL}}/login at line 6, column 12. Quote template values: "{{BASE_URL}}/login"'],
    ['spaced braces in a list', stage('    params:\n      urls:\n        - {{ HOST }}\n'),
      'Unquoted template value {{ HOST }} at line 7, column 11. Quote template values: "{{ HOST }}"'],
  ])('reports %s with its position and a hint', (_label, yaml, message) => {
    expect(errorsOf(yaml)).toEqual([`Invalid YAML syntax: Error: ${message}`]);
  });

  it('reports every unquoted template, not only the first', () => {
    const [error] = errorsOf('name: p\ndescription: {{A}}\nstages:\n  - name: a\n    command: {{B}}\n');
    expect(error).toContain('{{A}} at line 2, column 14');
    expect(error).toContain('{{B}} at line 5, column 14');
  });

  it('passes a quoted template through literally', () => {
    const result = parsePipelineContent(`name: p
description: "{{VAR}}"
stages:
  - name: a
    command: "{{CMD}}"
    params: { p: "{{VAR}}", url: "{{BASE_URL}}/login" }
`);
    expect(result.errors).toEqual([]);
    expect(result.pipeline!.description).toBe('{{VAR}}');
    expect(result.pipeline!.stages[0].command).toBe('{{CMD}}');
    expect(result.workflow!.steps[0].params).toEqual({ p: '{{VAR}}', url: '{{BASE_URL}}/login' });
  });

  it('keeps legitimate nested flow mappings', () => {
    const result = parsePipelineContent(stage(`    params:
      viewport: {width: 800, height: 600}
      nested: { a: { b: 1 }, c: [{ d: 2 }] }
      empty: {}
`));
    expect(result.errors).toEqual([]);
    expect(result.workflow!.steps[0].params).toEqual({
      viewport: { width: 800, height: 600 }, nested: { a: { b: 1 }, c: [{ d: 2 }] }, empty: {},
    });
    expect(validatePipeline(result.pipeline!).valid).toBe(true);
  });

  it('reports the template in `aqe ci` config too, through the shared reader', () => {
    const result = parseCIConfigContent('version: "1"\nname: {{PROJECT}}\n');
    expect(result.success).toBe(false);
    expect(result.errors.join('\n')).toContain('Unquoted template value {{PROJECT}} at line 2, column 7');
  });
});

describe('string fields in pipeline YAML (#1772)', () => {
  it.each([
    ['a mapping command', 'name: p\nstages:\n  - name: a\n    command: { run: x }\n', 'Stage 1 "command" must be a string'],
    ['a numeric stage name', 'name: p\nstages:\n  - name: 5\n    command: aqe test execute\n', 'Stage 1 "name" must be a string'],
    ['a list description', 'name: p\ndescription: [a]\nstages:\n  - command: aqe test execute\n', 'Pipeline "description" must be a string'],
    ['a non-string condition path', stage('    condition: { path: [a], operator: eq, value: 1 }\n'), 'Stage 1 condition "path" must be a string'],
    ['a non-string trigger source_domain', 'name: p\ntriggers:\n  - event: push\n    source_domain: { a: 1 }\nstages:\n  - command: aqe test execute\n',
      'Trigger 1 "source_domain" must be a string'],
  ])('rejects %s with a validation error instead of crashing', (_label, yaml, message) => {
    expect(errorsOf(yaml)).toEqual([`${message}; quote values that contain YAML syntax`]);
  });
});
