/**
 * CodeQL js/polynomial-redos (code-scanning alert 242): the Flutter generator
 * derived the `.mocks.dart` import from the import path with an unanchored
 * `/.*\//`, which backtracks quadratically on a long path that has no `/`.
 * The basename is now taken with lastIndexOf: linear, and the same result as
 * the original expression for every path without a line break.
 */

import { describe, it, expect } from 'vitest';
import { FlutterTestGenerator } from '../../../../src/domains/test-generation/generators/flutter-test-generator';
import type { ClassInfo } from '../../../../src/domains/test-generation/interfaces';

/** The original derivation, used only on short inputs as the oracle. */
const ORIGINAL = (importPath: string): string =>
  importPath.replace(/\.dart$/, '_test.mocks.dart').replace(/.*\//, '');

/** A class with a service-typed constructor parameter, so the generator emits mocks. */
const SERVICE: ClassInfo = {
  name: 'UserService',
  methods: [],
  properties: [],
  isExported: true,
  hasConstructor: true,
  constructorParams: [{ name: 'repository', type: 'UserRepository', optional: false, defaultValue: undefined }],
};

const generate = (importPath: string): string =>
  new FlutterTestGenerator().generateTests({
    moduleName: 'UserService',
    importPath,
    testType: 'unit',
    patterns: [],
    analysis: { functions: [], classes: [SERVICE] },
  });

function* strings(alphabet: string[], maxLength: number): Generator<string> {
  let level = [''];
  for (let len = 1; len <= maxLength; len++) {
    const next: string[] = [];
    for (const prefix of level) for (const c of alphabet) next.push(prefix + c);
    yield* next;
    level = next;
  }
}

describe('Flutter .mocks.dart import derivation (CodeQL alert 242)', () => {
  it.each([
    ['package:my_app/services/user_service.dart', 'user_service_test.mocks.dart'],
    ['user_service.dart', 'user_service_test.mocks.dart'],
    ['lib/src/a.dart/user.dart', 'user_test.mocks.dart'],
    ['package:my_app/', ''],
  ])('imports the mocks of %s as %j', (importPath, mocks) => {
    expect(generate(importPath)).toContain(`import '${mocks}';\n`);
  });

  it('matches the original expression on every short path over the relevant alphabet', () => {
    let checked = 0;
    for (const body of strings(['a', '/', '.', 'd', ':'], 6)) {
      for (const importPath of [body, `${body}.dart`]) {
        const expected = ORIGINAL(importPath);
        if (!generate(importPath).includes(`import '${expected}';\n`)) {
          throw new Error(`mismatch for ${JSON.stringify(importPath)}: original ${JSON.stringify(expected)}`);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(30_000);
  });

  // The one difference: `.` does not match a line break, so the original cut
  // only up to the last '/' before the first line break. A Dart import path
  // cannot contain one; the basename is now taken after the last '/'.
  it('takes the basename after the last slash of a path with a line break', () => {
    expect(ORIGINAL('lib/a\nb/c.dart')).toBe('a\nb/c_test.mocks.dart');
    expect(generate('lib/a\nb/c.dart')).toContain(`import 'c_test.mocks.dart';\n`);
  });

  it('stays linear on a 100k-character import path without a slash', () => {
    const importPath = 'a'.repeat(100_000);
    const started = performance.now();
    const code = generate(importPath);
    const elapsed = performance.now() - started;
    expect(code).toContain(`import '${importPath}';\n`);
    expect(elapsed).toBeLessThan(250);
  });
});
