/**
 * #1653: the dangerous-command guard policy. Now that the guard sees the real
 * command, every deny rule is checked for false positives on ordinary
 * commands, and the strict-only rules (git push --force, git reset --hard)
 * only warn unless AQE_STRICT_COMMAND_GUARD is set.
 */

import { describe, it, expect } from 'vitest';
import {
  commandFromFlag,
  evaluateCommand,
  isStrictCommandGuard,
} from '../../../../src/cli/commands/hooks-handlers/command-guard.js';

const deniedReason = (command: string, strict = false) => evaluateCommand(command, { strict }).denied?.reason ?? null;

describe('evaluateCommand: always denied', () => {
  it.each([
    ['rm -rf /', 'root'],
    ['rm -fr /', 'root'],
    ['rm -r -f /', 'root'],
    ['rm -Rf /*', 'root'],
    ['rm --recursive --force /', 'root'],
    ['rm -rf --no-preserve-root /', 'root'],
    ['sudo rm -rf /', 'root'],
    ['timeout 10 rm -rf /', 'root'],
    ['bash -c "rm -rf /"', 'root'],
    ["sh -c 'rm -rf /'", 'root'],
    ['rm -rf "/"', 'root'],
    ['/bin/rm -rf /', 'root'],
    ['cd /tmp && rm -rf /', 'root'],
    ['echo start; rm -rf build /', 'root'],
    ['rm -rf ~', 'home'],
    ['rm -rf ~/', 'home'],
    ['rm -rf ~/*', 'home'],
    ['rm -rf $HOME', 'home'],
    ['rm -rf "$HOME"', 'home'],
    ['rm -rf ${HOME}/', 'home'],
  ])('denies a recursive delete of %s (%s)', (command, target) => {
    expect(deniedReason(command)).toBe(target === 'root'
      ? 'Recursive delete of root filesystem'
      : 'Recursive delete of home directory');
  });

  it.each([
    ['mkfs.ext4 /dev/sdb1', 'Filesystem format operation'],
    ['sudo mkfs -t ext4 /dev/nvme0n1p1', 'Filesystem format operation'],
    ['/sbin/mkfs.xfs /dev/vdb', 'Filesystem format operation'],
    ['dd if=/dev/zero of=/dev/sda bs=1M', 'Direct disk write via dd'],
    ['sudo dd of=/dev/nvme0n1 if=image.iso', 'Direct disk write via dd'],
    ['dd if=img of=/dev/disk2', 'Direct disk write via dd'],
    ['cat image.iso > /dev/sdb', 'Direct write to block device'],
    ['echo x >/dev/mmcblk0', 'Direct write to block device'],
    [':(){ :|:& };:', 'Fork bomb detected'],
    [':() { : | : & }; :', 'Fork bomb detected'],
    ['chmod 777 deploy.sh', 'World-writable permissions are a security risk'],
    ['chmod -R 777 public', 'World-writable permissions are a security risk'],
    ['chmod 0777 x', 'World-writable permissions are a security risk'],
    ['psql -c "DROP TABLE users"', 'Destructive SQL operation'],
    ['sqlite3 app.db "drop table sessions"', 'Destructive SQL operation'],
    ['echo "DROP DATABASE prod;" | mysql -u root', 'Destructive SQL operation'],
    ['PGPASSWORD=x psql -h db -c "DROP SCHEMA public CASCADE"', 'Destructive SQL operation'],
    ['bash -c "psql -c \'drop table t\'"', 'Destructive SQL operation'],
  ])('denies %s', (command, reason) => {
    expect(deniedReason(command)).toBe(reason);
  });
});

describe('evaluateCommand: no false positives on ordinary commands', () => {
  it.each([
    'rm -rf /tmp/x',
    'rm -rf /tmp',
    'rm -rf /.cache/aqe',
    'rm -rf ./build',
    'rm -rf build dist',
    'rm -rf node_modules',
    'rm -rf ~/project/build',
    'rm -rf $HOME/.cache/npm',
    'rm -f /',
    'ls /',
    'echo / && rm -rf ./out',
    'mkfs.ext4 disk.img',
    'grep -rn mkfs src/',
    'man mkfs',
    'dd if=/dev/zero of=./disk.img bs=1M count=10',
    'npm test > /dev/null 2>&1',
    'chmod 755 script.sh',
    'chmod 7777 x',
    'chmod u+x run.sh',
    'git commit -m "drop table support from psql docs"',
    'grep -rn "DROP TABLE" migrations/',
    'npm run migrate',
    'git push origin main',
    'git push --force-with-lease origin feature',
    'git push --follow-tags',
    'git push --set-upstream origin fix/force-thing',
    'git reset --soft HEAD~1',
    'git reset HEAD file.ts',
    'git status',
    'npx vitest run tests/unit',
    '',
    '   ',
  ])('allows %j', (command) => {
    expect(evaluateCommand(command).denied).toBeNull();
    expect(evaluateCommand(command, { strict: true }).denied).toBeNull();
  });
});

describe('evaluateCommand: strict-only rules', () => {
  it.each([
    ['git push --force', 'Force push can overwrite remote history'],
    ['git push origin main --force', 'Force push can overwrite remote history'],
    ['git push -f origin main', 'Force push can overwrite remote history'],
    ['git -C repo push -f', 'Force push can overwrite remote history'],
    ['git reset --hard', 'Hard reset discards uncommitted changes'],
    ['git reset --hard origin/main', 'Hard reset discards uncommitted changes'],
    ['git -c core.x=y reset --hard HEAD', 'Hard reset discards uncommitted changes'],
  ])('%s only warns by default and is denied in strict mode', (command, reason) => {
    const lax = evaluateCommand(command);
    expect(lax.denied).toBeNull();
    expect(lax.warnings).toContain(`${reason} (set AQE_STRICT_COMMAND_GUARD=1 to block)`);
    expect(deniedReason(command, true)).toBe(reason);
  });
});

describe('evaluateCommand: warnings', () => {
  it.each([
    ['rm -rf ./build', 'Recursive force delete'],
    ['rm -rf .agentic-qe/cache', 'Deleting AQE data files'],
    ['git clean -fdx', 'Force cleaning untracked files'],
    ['node server.js > /dev/null 2>&1 & disown', 'Detached background process'],
    ['grep -rn "DROP TABLE" migrations/', 'Mentions a destructive SQL statement (DROP)'],
  ])('%s warns: %s', (command, warning) => {
    const verdict = evaluateCommand(command);
    expect(verdict.denied).toBeNull();
    expect(verdict.warnings).toContain(warning);
  });

  it('an ordinary command has no warnings', () => {
    expect(evaluateCommand('npm test').warnings).toEqual([]);
  });

  it('only inspects the first 64 KiB of a command and returns promptly', () => {
    const started = Date.now();
    const verdict = evaluateCommand(`git ${'-c -c '.repeat(20000)}x`);
    expect(verdict.denied).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('isStrictCommandGuard', () => {
  it.each([
    [{ AQE_STRICT_COMMAND_GUARD: '1' }, true],
    [{ AQE_STRICT_COMMAND_GUARD: 'true' }, true],
    [{ AQE_STRICT_COMMAND_GUARD: '0' }, false],
    [{}, false],
  ])('%j -> %s', (env, expected) => {
    expect(isStrictCommandGuard(env as NodeJS.ProcessEnv)).toBe(expected);
  });
});

describe('commandFromFlag', () => {
  it.each([
    [undefined, ''],
    ['', ''],
    ['$TOOL_INPUT_command', ''],
    ['${TOOL_INPUT_command}', ''],
    ['%TOOL_INPUT_command%', ''],
    ['ls -la', 'ls -la'],
    ['echo $TOOL_INPUT_command', 'echo $TOOL_INPUT_command'],
  ])('%j -> %j', (value, expected) => {
    expect(commandFromFlag(value)).toBe(expected);
  });
});
