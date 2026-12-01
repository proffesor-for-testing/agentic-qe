/**
 * Issue #1506: five skills tell the agent to append each run to a history file. The
 * snippet read `.claude/skills/<skill>/run-history.json`, which only `aqe init` writes,
 * so in a plugin-only install (or any host without that tree) the first read threw
 * ENOENT. The history now lives in the project at `.agentic-qe/run-history/<skill>.json`
 * and the snippet creates it on the first run.
 *
 * Runs each skill's snippet (placeholders filled in) as a real `node -e` process in an
 * empty project directory, twice, for every tree that ships the skill.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..', '..', '..');
const SKILLS = ['mutation-testing', 'qe-coverage-analysis', 'qe-quality-assessment', 'security-testing', 'performance-testing'];
const TREES = ['.claude/skills', 'assets/skills', 'plugins/agentic-qe-fleet/skills'];

const CASES = TREES.flatMap((tree) =>
  SKILLS.filter((skill) => existsSync(join(ROOT, tree, skill, 'SKILL.md'))).map((skill) => ({ tree, skill })));

/** The `node -e "..."` script under the skill's "## Run History" heading. */
function runHistoryScript(skillMd: string): string {
  const section = readFileSync(skillMd, 'utf8').split('\n## Run History\n')[1]?.split('\n## ')[0] ?? '';
  const script = /node -e "\n([\s\S]*?)\n"\n```/.exec(section)?.[1];
  if (!script) throw new Error(`no run-history snippet in ${skillMd}`);
  // Placeholders the agent fills in (SCORE, P95, ...) become numbers.
  return script.replace(/\b(?!JSON\b)[A-Z][A-Z0-9_]+\b/g, '1');
}

describe('run-history snippets work without .claude/skills (#1506)', () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'aqe-run-history-1506-'));
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  it('covers every shipped copy of the five skills', () => {
    expect(CASES.filter((c) => c.tree.startsWith('plugins/')).map((c) => c.skill).sort())
      .toEqual(['mutation-testing', 'qe-coverage-analysis', 'qe-quality-assessment']);
    expect(CASES).toHaveLength(13);
  });

  it.each(CASES)('$tree/$skill: creates the history on the first run and appends on the next', ({ tree, skill }) => {
    const script = runHistoryScript(join(ROOT, tree, skill, 'SKILL.md'));
    expect(script).not.toContain('.claude/');

    execFileSync(process.execPath, ['-e', script], { cwd: project });
    execFileSync(process.execPath, ['-e', script], { cwd: project });

    const history = JSON.parse(readFileSync(join(project, '.agentic-qe', 'run-history', `${skill}.json`), 'utf8'));
    expect(history.runs).toHaveLength(2);
    expect(history.runs[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
