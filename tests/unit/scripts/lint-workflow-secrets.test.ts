/**
 * #1545 (eval plan A17): provider keys must never be reachable from code a
 * fork PR controls. Each fixture is a minimal workflow that the lint must
 * reject (or accept), plus a run against the repository's own workflows.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import YAML from 'yaml';
import {
  isProviderKey,
  lintWorkflow,
  lintWorkflowDir,
  sharedKeyWarnings,
  untrustedEventsReaching,
} from '../../../scripts/lint-workflow-secrets.mjs';

const ROOT = path.resolve(__dirname, '../../..');

function rules(yaml: string): string[] {
  return lintWorkflow('wf.yml', YAML.parse(yaml))
    .filter((f: { level: string }) => f.level === 'error')
    .map((f: { rule: string }) => f.rule);
}

const SAFE_LANE = `
on:
  schedule: [{ cron: '0 3 * * 1' }]
  workflow_dispatch:
jobs:
  live:
    environment: live-evals-regression
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Run lane
        env:
          ANTHROPIC_API_KEY: \${{ secrets.AQE_EVAL_REGRESSION_ANTHROPIC_KEY }}
        run: npm run eval:live
`;

describe('lint-workflow-secrets', () => {
  it('should_recogniseProviderKeys_only', () => {
    expect(isProviderKey('ANTHROPIC_API_KEY')).toBe(true);
    expect(isProviderKey('OPENROUTER_API_KEY')).toBe(true);
    expect(isProviderKey('CLAUDE_CODE_OAUTH_TOKEN')).toBe(true);
    expect(isProviderKey('NPM_TOKEN')).toBe(false);
    expect(isProviderKey('N8N_API_KEY')).toBe(false);
  });

  it('should_accept_theDocumentedLiveLanePattern', () => {
    expect(rules(SAFE_LANE)).toEqual([]);
  });

  it('should_reject_pullRequestTargetWithHeadCheckout', () => {
    const wf = `
on: pull_request_target
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - run: npm test
`;
    expect(rules(wf)).toContain('prt-head-checkout');
  });

  it('should_reject_ghPrCheckoutInPullRequestTarget', () => {
    const wf = `
on: { pull_request_target: { types: [opened] } }
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: gh pr checkout \${{ github.event.pull_request.number }}
`;
    expect(rules(wf)).toContain('prt-head-checkout');
  });

  it('should_reject_keyInWorkflowEnv', () => {
    const wf = SAFE_LANE.replace('jobs:', 'env:\n  OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}\njobs:');
    expect(rules(wf)).toContain('key-workflow-env');
  });

  it('should_reject_keyInJobEnv', () => {
    const wf = SAFE_LANE.replace(
      '    runs-on: ubuntu-latest',
      '    runs-on: ubuntu-latest\n    env:\n      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}'
    );
    expect(rules(wf)).toContain('key-job-env');
  });

  it('should_reject_keyWithoutProtectedEnvironment', () => {
    expect(rules(SAFE_LANE.replace('    environment: live-evals-regression\n', ''))).toContain(
      'key-no-environment'
    );
  });

  it('should_reject_keyReachableFromForkPullRequest', () => {
    const wf = SAFE_LANE.replace('  workflow_dispatch:', '  workflow_dispatch:\n  pull_request:');
    expect(rules(wf)).toContain('key-untrusted-event');
  });

  it('should_accept_pullRequest_withSameRepoGuard', () => {
    const wf = SAFE_LANE.replace('  workflow_dispatch:', '  workflow_dispatch:\n  pull_request:').replace(
      '    environment:',
      "    if: github.event.pull_request.head.repo.full_name == github.repository\n    environment:"
    );
    expect(rules(wf)).toEqual([]);
  });

  it('should_reject_keyInPullRequestTarget_evenWithSameRepoGuard', () => {
    const wf = SAFE_LANE.replace('  workflow_dispatch:', '  workflow_dispatch:\n  pull_request_target:').replace(
      '    environment:',
      "    if: github.event.pull_request.head.repo.full_name == github.repository\n    environment:"
    );
    expect(rules(wf)).toContain('key-untrusted-event');
  });

  it('should_reject_secretsDump_andInheritFromUntrustedEvents', () => {
    const wf = `
on: pull_request_target
jobs:
  call:
    uses: ./.github/workflows/reusable.yml
    secrets: inherit
  dump:
    runs-on: ubuntu-latest
    steps:
      - run: echo '\${{ toJSON(secrets) }}'
`;
    expect(rules(wf)).toEqual(expect.arrayContaining(['inherit-untrusted', 'secrets-dump']));
  });

  it('should_dropEventsExcludedByJobIf', () => {
    expect(untrustedEventsReaching(['pull_request', 'release'], "github.event_name != 'pull_request'")).toEqual([]);
    expect(untrustedEventsReaching(['pull_request', 'schedule'], "github.event_name == 'schedule'")).toEqual([]);
    expect(untrustedEventsReaching(['pull_request'], undefined)).toEqual(['pull_request']);
  });

  it('should_warn_when_oneKeyServesSeveralLanes', () => {
    const uses = [
      { secret: 'ANTHROPIC_API_KEY', where: 'a.yml#x' },
      { secret: 'ANTHROPIC_API_KEY', where: 'b.yml#y' },
    ];
    expect(sharedKeyWarnings(uses)).toEqual([expect.objectContaining({ rule: 'key-shared', level: 'warning' })]);
  });

  it('should_findNoErrors_inThisRepositorysWorkflows', () => {
    const errors = lintWorkflowDir(path.join(ROOT, '.github/workflows')).filter(
      (f: { level: string }) => f.level === 'error'
    );
    expect(errors).toEqual([]);
  });
});
