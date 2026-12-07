/**
 * toJsLiteral: JSON.stringify output with `<`, `>`, U+2028 and U+2029 escaped
 * (CodeQL js/bad-code-sanitization, code-scanning alerts 224 and 225).
 */
import { runInNewContext } from 'node:vm';
import { describe, it, expect } from 'vitest';
import { toJsLiteral } from '../../../../src/shared/security/js-literal';

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

describe('toJsLiteral', () => {
  it('escapes <, >, U+2028 and U+2029 and nothing else beyond JSON quoting', () => {
    let ascii = '';
    for (let c = 0x20; c < 0x7f; c++) ascii += String.fromCharCode(c);
    const input = `${ascii}${LS}${PS}`;
    const escapes: Record<string, string> = {
      '"': '\\"', '\\': '\\\\', '<': '\\u003c', '>': '\\u003e', [LS]: '\\u2028', [PS]: '\\u2029',
    };

    const literal = toJsLiteral(input);

    for (const unsafe of ['<', '>', LS, PS]) expect(literal).not.toContain(unsafe);
    expect(literal).toBe(`"${[...input].map((ch) => escapes[ch] ?? ch).join('')}"`);
  });

  it.each([
    ['a script end tag', '</script><!--<script>-->'],
    ['backslashes before an escaped character', '\\<\\\\>'],
    ['line and paragraph separators', `a${LS}b${PS}c`],
    ['an object with unsafe keys and values', { '</script>': [`${LS}<`, { '<!--': '-->' }], n: 1.5, ok: true, none: null }],
  ])('round-trips %s as JSON and as JavaScript', (_name, value) => {
    const literal = toJsLiteral(value);

    expect(JSON.parse(literal)).toEqual(value);
    expect(runInNewContext(`(${literal})`)).toEqual(value);
  });

  it('leaves values without unsafe characters exactly as JSON.stringify writes them', () => {
    for (const value of [0, -1.25, true, null, 'plain "quoted" text', ['a', { b: 'c' }]]) {
      expect(toJsLiteral(value)).toBe(JSON.stringify(value));
    }
  });

  it('renders values JSON.stringify skips as undefined, like the template literal it replaces', () => {
    expect(toJsLiteral(undefined)).toBe('undefined');
    expect(toJsLiteral(() => 1)).toBe('undefined');
    expect(toJsLiteral(Symbol('s'))).toBe('undefined');
  });
});
