/**
 * #1697: requirements_validate on a directory listed source-code files only,
 * so a directory of .md/.feature requirement docs reported
 * requirementsAnalyzed: 0. The handler now walks requirement-document
 * extensions and keeps the walker's ignored directories and file cap.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerRequirementsHandlers } from '../../../../src/coordination/handlers/requirements-handlers';
import { discoverSourceFiles } from '../../../../src/coordination/handlers/handler-utils';
import type { InstanceTaskHandler } from '../../../../src/coordination/handlers/handler-types';

type ReqResult = { success: boolean; value?: { requirementsAnalyzed: number; files: string[]; warning: string }; error?: Error };

describe('requirements_validate on a directory (#1697)', () => {
  const handlers = new Map<string, InstanceTaskHandler>();
  registerRequirementsHandlers({ registerHandler: (type: string, fn: InstanceTaskHandler) => handlers.set(type, fn) } as never);
  const run = async (requirementsPath?: string) =>
    (await handlers.get('validate-requirements')!({ payload: { requirementsPath } } as never)) as ReqResult;
  let root: string;
  const savedRoot = process.env.AQE_PROJECT_ROOT;
  const write = (rel: string, text = 'x\n') => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1697-req-')));
    write('reqs/login.md', '# Login\nThe user can log in.\n');
    write('reqs/features/checkout.feature', 'Feature: Checkout\n');
    write('reqs/legacy/export.gherkin', 'Feature: Export\n');
    write('reqs/notes.txt', 'The system shall export CSV.\n');
    write('reqs/spec.rst', 'Spec\n====\n');
    write('reqs/tests/features/search.feature', 'Feature: Search\n');
    write('reqs/app.ts', 'export const x = 1;\n');
    write('reqs/data.json', '{}\n');
    write('reqs/node_modules/pkg/README.md', '# dep\n');
    write('reqs/.git/description.txt', 'git\n');
    write('reqs/dist/CHANGELOG.md', '# built\n');
    process.env.AQE_PROJECT_ROOT = root;
  });

  afterEach(() => {
    process.env.AQE_PROJECT_ROOT = savedRoot;
    rmSync(root, { recursive: true, force: true });
  });

  it('inventories every requirement document in a directory, nested ones included', async () => {
    const result = await run(join(root, 'reqs'));

    expect(result.success, String(result.error)).toBe(true);
    expect(result.value!.requirementsAnalyzed).toBe(6);
    expect([...result.value!.files].sort()).toEqual([
      'features/checkout.feature', 'legacy/export.gherkin', 'login.md', 'notes.txt', 'spec.rst',
      'tests/features/search.feature',
    ]);
    expect(result.value!.warning).not.toContain('No requirement files');
  });

  it('skips ignored directories (node_modules, .git, dist) and non-document files', async () => {
    const result = await run(join(root, 'reqs'));

    for (const f of result.value!.files) {
      expect(f).not.toMatch(/node_modules|\.git\/|dist\/|\.ts$|\.json$/);
    }
  });

  it('does not follow a symlink that points outside the project', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1697-outside-')));
    try {
      writeFileSync(join(outside, 'secret.md'), '# secret\n');
      symlinkSync(join(outside, 'secret.md'), join(root, 'reqs', 'linked.md'));
      symlinkSync(outside, join(root, 'reqs', 'linked-dir'));

      const result = await run(join(root, 'reqs'));

      expect(result.value!.requirementsAnalyzed).toBe(6);
      expect(result.value!.files.some(f => f.includes('linked'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('still refuses a directory outside the project', async () => {
    const result = await run('../outside-1697');

    expect(result.success).toBe(false);
  });

  it('reports 0 with the warning for a directory with no requirement documents', async () => {
    write('empty/app.ts', 'export const y = 2;\n');

    const result = await run(join(root, 'empty'));

    expect(result.success).toBe(true);
    expect(result.value!.requirementsAnalyzed).toBe(0);
    expect(result.value!.warning).toContain('No requirement files');
  });

  it('still inventories a single requirements file and ignores a single source file', async () => {
    expect((await run(join(root, 'reqs', 'login.md'))).value!.requirementsAnalyzed).toBe(1);
    expect((await run(join(root, 'reqs', 'app.ts'))).value!.requirementsAnalyzed).toBe(0);
  });
});

describe('discoverSourceFiles extensions option (#1697)', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'aqe-1697-discover-')));
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `r${i}.md`), '# r\n');
    writeFileSync(join(dir, 'main.ts'), 'export {};\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists only the given extensions', async () => {
    const files = await discoverSourceFiles(dir, { extensions: ['.md'] });

    expect(files).toHaveLength(5);
    expect(files.every(f => f.endsWith('.md'))).toBe(true);
  });

  it('keeps the maxFiles cap', async () => {
    expect(await discoverSourceFiles(dir, { extensions: ['.md'], maxFiles: 2 })).toHaveLength(2);
  });

  it('leaves the default source scope unchanged', async () => {
    expect(await discoverSourceFiles(dir)).toEqual([join(dir, 'main.ts')]);
  });
});
