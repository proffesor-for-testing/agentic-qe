/**
 * Agentic QE v3 - Security: JavaScript literals for generated code
 *
 * `JSON.stringify` output is a valid JavaScript literal for any ES2019+
 * parser, but on its own it is not a safe encoding for code that may end up
 * inside an HTML `<script>` block (`</script>`, `<!--`), and U+2028/U+2029
 * ended a string literal in parsers before ES2019 (CodeQL
 * js/bad-code-sanitization). These characters can only occur inside string
 * literals of JSON text, where a `\uXXXX` escape denotes the same character,
 * so escaping them leaves the evaluated value unchanged.
 */

/** `<`, `>`, U+2028 (Zl) and U+2029 (Zp). */
const UNSAFE_IN_SCRIPT = /[<>\p{Zl}\p{Zp}]/gu;

/**
 * Serialize `value` as a JavaScript literal for interpolation into generated
 * source: JSON.stringify, then `<`, `>`, U+2028 and U+2029 as `\uXXXX`.
 *
 * A value JSON.stringify does not serialize (undefined, a function, a symbol)
 * yields `undefined`, the text a template literal would have produced for it.
 */
export function toJsLiteral(value: unknown): string {
  const json: string | undefined = JSON.stringify(value);
  if (json === undefined) return 'undefined';
  return json.replace(UNSAFE_IN_SCRIPT, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
