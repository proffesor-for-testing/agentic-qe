/**
 * #1683: the task executor refuses a malformed generate-tests / execute-tests
 * payload (it can arrive through task_submit) as a caller error, instead of a
 * Node fs or JavaScript error.
 * #1684: validate-contracts marks a contract it could not read
 * (contractUnreadable) so contract_validate can answer success: false; a
 * contract that was read keeps its valid / invalid verdict.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { registerRequirementsHandlers } from '../../../../src/coordination/handlers/requirements-handlers';
import { registerTestExecutionHandlers } from '../../../../src/coordination/handlers/test-execution-handlers';
import type { InstanceTaskHandler } from '../../../../src/coordination/handlers/handler-types';
import { isCallerInputError } from '../../../../src/shared/error-utils';

type Outcome = { success: boolean; value?: Record<string, unknown>; error?: Error };

function handlersFrom(register: (ctx: never) => void, extra: Record<string, unknown> = {}) {
  const handlers = new Map<string, InstanceTaskHandler>();
  register({ registerHandler: (type: string, fn: InstanceTaskHandler) => handlers.set(type, fn), ...extra } as never);
  return async (type: string, payload: Record<string, unknown>) =>
    (await handlers.get(type)!({ payload } as never)) as Outcome;
}

describe('#1683 executor refuses malformed test payloads as caller errors', () => {
  const getTestGenerator = vi.fn();
  const run = handlersFrom(registerTestExecutionHandlers as never, { getTestGenerator });

  it.each([
    ['generate-tests', { sourceCode: 12345, language: 'typescript' }, 'Invalid generate-tests payload: sourceCode must be a string.'],
    ['generate-tests', { sourceFiles: 'src/a.ts' }, 'Invalid generate-tests payload: sourceFiles must be an array of file paths.'],
    ['generate-tests', { sourceFiles: ['src/a.ts', 7] }, 'Invalid generate-tests payload: sourceFiles must be an array of file paths.'],
    ['execute-tests', { testFiles: 'not-a-array' }, 'Invalid execute-tests payload: testFiles must be an array of test file paths.'],
    ['execute-tests', { testFiles: ['a.test.ts', null] }, 'Invalid execute-tests payload: testFiles must be an array of test file paths.'],
  ])('%s %j', async (type, payload, message) => {
    const result = await run(type, payload);

    expect(result.success).toBe(false);
    expect(result.error?.message).toBe(message);
    expect(isCallerInputError(result.error)).toBe(true);
    expect(getTestGenerator).not.toHaveBeenCalled();
  });
});

describe('#1684 validate-contracts marks a contract it could not read', () => {
  let root: string;
  const run = handlersFrom(registerRequirementsHandlers as never);
  const validate = async (contractPath: string) => (await run('validate-contracts', { contractPath })).value!;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aqe-1684-contract-')));
    vi.stubEnv('AQE_PROJECT_ROOT', root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('marks a missing contract file as unreadable, with the read error', async () => {
    const value = await validate(path.join(root, 'contracts', 'missing.json'));

    expect(value).toMatchObject({ valid: false, contractUnreadable: true });
    expect(value.error).toMatch(/^Could not read or parse contract file: Cannot read .*missing\.json: not-found$/);
  });

  it('marks a call with no contract path as unreadable', async () => {
    expect(await validate('')).toMatchObject({ valid: false, contractUnreadable: true });
  });

  it('keeps an unparseable contract as an invalid verdict, not unreadable', async () => {
    const broken = path.join(root, 'broken.json');
    fs.writeFileSync(broken, 'not json');

    const value = await validate(broken);

    expect(value).toMatchObject({ valid: false, error: 'Could not read or parse contract file: invalid JSON' });
    expect(value.contractUnreadable).toBeUndefined();
  });

  it('keeps a readable, valid contract unmarked', async () => {
    const good = path.join(root, 'good.json');
    fs.writeFileSync(good, '{"openapi": "3.0.0"}');

    const value = await validate(good);

    expect(value).toMatchObject({ valid: true });
    expect(value.contractUnreadable).toBeUndefined();
  });
});
