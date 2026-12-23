/**
 * E2E step values reach the page as JavaScript string literals (sibling sweep
 * of CodeQL js/bad-code-sanitization, alerts 224/225). Assertion and a11y-check
 * steps pasted `target`, `expected`, attribute and class names into the
 * evaluated script inside '...': a quote broke the script or ran as code, and a
 * backslash escape changed the value. Each script runs here in node:vm against
 * a stub page that records what it was asked for.
 */
import { runInNewContext } from 'node:vm';
import { describe, it, expect } from 'vitest';
import { AssertionHandlers } from '../../../../../../src/domains/test-execution/services/e2e/assertion-handlers';
import { StepExecutors } from '../../../../../../src/domains/test-execution/services/e2e/step-executors';
import type { BrowserOrchestrator } from '../../../../../../src/domains/test-execution/services/e2e/browser-orchestrator';
import type { StepExecutionContext } from '../../../../../../src/domains/test-execution/services/e2e/types';
import type { IBrowserClient } from '../../../../../../src/integrations/browser/types';
import type { A11yCheckStep, AssertStep, AssertionType } from '../../../../../../src/domains/test-execution/types';

interface StubElement { value?: string; attribute?: string; classes?: string[] }

/** A unified browser client whose `evaluate` runs the script in node:vm against a stub page. */
function stubPage(text: string, elements: Record<string, StubElement>) {
  const queried: string[] = [];
  const axeRuns: unknown[] = [];
  const toNode = (e: StubElement) => ({
    value: e.value,
    disabled: false,
    getAttribute: () => e.attribute ?? null,
    classList: { contains: (name: string) => (e.classes ?? []).includes(name) },
  });
  const page: Record<string, unknown> = {
    document: {
      body: { innerText: text },
      querySelector: (s: string) => { queried.push(s); return elements[s] ? toNode(elements[s]) : null; },
      querySelectorAll: (s: string) => { queried.push(s); return elements[s] ? [toNode(elements[s])] : []; },
    },
    axe: {
      run: async (context: unknown, options: unknown) => {
        axeRuns.push(JSON.parse(JSON.stringify([context, options])));
        return { violations: [], passes: [], incomplete: [], inapplicable: [] };
      },
    },
  };
  page.window = page;
  const client = {
    tool: 'stub',
    evaluate: async (script: string) => {
      try {
        return { success: true, value: await runInNewContext(script, page) };
      } catch (error) {
        return { success: false, error };
      }
    },
  };
  return { client: client as unknown as IBrowserClient, page, queried, axeRuns };
}

const context = {} as StepExecutionContext;
const handlers = new AssertionHandlers({} as BrowserOrchestrator, () => {});
const assertStep = (assertion: AssertionType, target: string | undefined, options: Partial<AssertStep['options']> = {}) =>
  ({ id: 'assert', type: 'assert', description: 'assert', target, options: { assertion, ...options } }) as AssertStep;

/** A selector with quotes, and one with a CSS escape (`#user\:name`). */
const SELECTORS = [`input[name='q']`, '#user\\:name'];

describe.each(SELECTORS)('assertion steps on %s', (selector) => {
  it.each<[AssertionType, StubElement, Partial<AssertStep['options']>]>([
    ['element-value', { value: `it's` }, { expected: `it's` }],
    ['element-attribute', { attribute: `Don't` }, { expected: `Don't`, attributeName: 'aria-label' }],
    ['element-count', {}, { count: 1 }],
    ['element-class', { classes: [`it's-on`] }, { className: `it's-on` }],
    ['element-enabled', {}, {}],
  ])('%s queries the selector as written', async (assertion, element, options) => {
    const { client, queried } = stubPage('', { [selector]: element });

    await handlers.performUnifiedAssertion(assertion, client, assertStep(assertion, selector, options), context);

    expect(queried).toEqual([selector]);
  });
});

describe('page-has-text', () => {
  it('finds expected text with quotes and a backslash', async () => {
    const expected = `Don't "panic" \\ now`;
    const { client } = stubPage(`Notice: ${expected}.`, {});

    await expect(handlers.performUnifiedAssertion('page-has-text', client, assertStep('page-has-text', undefined, { expected }), context))
      .resolves.toMatchObject({ actual: true });
  });
});

it('does not run a target as code', async () => {
  const target = `x'); globalThis.injected = true; ('`;
  const { client, page, queried } = stubPage('', {});

  await handlers.performUnifiedAssertion('element-value', client, assertStep('element-value', target, { expected: 'v' }), context)
    .catch(() => undefined);

  expect(page.injected).toBeUndefined();
  expect(queried).toEqual([target]);
});

describe.each(SELECTORS)('a11y-check step on %s', (selector) => {
  it('passes the target and tags to axe.run as written', async () => {
    const { client, axeRuns } = stubPage('', {});
    const executors = new StepExecutors({} as never, { getClient: () => client } as unknown as BrowserOrchestrator, () => {});
    const step = { id: 'a11y', type: 'a11y-check', description: 'a11y', target: selector, options: { tags: ['wcag2a', `it's`] } };

    await executors.executeStep(step as A11yCheckStep, context);

    expect(axeRuns).toEqual([[selector, { runOnly: ['wcag2a', `it's`] }]]);
  });
});
