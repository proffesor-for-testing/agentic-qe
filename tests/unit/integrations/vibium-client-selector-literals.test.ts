/**
 * VibiumClientImpl passes selectors to the page as JavaScript string literals
 * (sibling sweep of CodeQL js/bad-code-sanitization, alerts 224/225).
 * findElements and type({ clear }) escaped only backslashes and single quotes,
 * so a selector with a line break (CSS whitespace) left an unterminated string
 * literal. Each script runs here in node:vm against a stub page.
 */
import { runInNewContext } from 'node:vm';
import { describe, it, expect } from 'vitest';
import { VibiumClientImpl } from '../../../src/integrations/vibium/client';

interface StubNode { tagName: string; textContent: string; value?: string }

/** A client whose session evaluates scripts in node:vm against a stub page holding `nodes`. */
function clientOnStubPage(nodes: Record<string, StubNode>) {
  const queried: string[] = [];
  const page = {
    document: {
      querySelector: (s: string) => { queried.push(s); return nodes[s] ?? null; },
      querySelectorAll: (s: string) => { queried.push(s); return nodes[s] ? [nodes[s]] : []; },
    },
  };
  const vibe = {
    evaluate: async (script: string) => runInNewContext(script, page),
    find: async () => ({ type: async () => undefined }),
  };
  const client = new VibiumClientImpl();
  (client as unknown as { vibeInstance: unknown }).vibeInstance = vibe;
  return { client, queried };
}

describe.each([
  ['a line break', 'input[name="a"],\ninput[name="b"]'],
  ['a quote and a backslash', `[data-note='a\\b']`],
])('VibiumClientImpl selector with %s', (_name, selector) => {
  it('findElements queries the selector as written', async () => {
    const { client, queried } = clientOnStubPage({ [selector]: { tagName: 'INPUT', textContent: ' x ' } });

    const result = await client.findElements({ selector });

    expect(result).toMatchObject({ success: true, value: [{ tagName: 'input', textContent: 'x' }] });
    expect(queried).toEqual([selector]);
  });

  it('type({ clear: true }) clears the element the selector names', async () => {
    const node: StubNode = { tagName: 'INPUT', textContent: '', value: 'old' };
    const { client, queried } = clientOnStubPage({ [selector]: node });

    const result = await client.type({ selector, text: 'new', clear: true });

    expect(result.success).toBe(true);
    expect(queried).toEqual([selector]);
    expect(node.value).toBe('');
  });
});
