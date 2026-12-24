# Live eval lane template (provider keys)

> Issue #1545 · eval plan action A17 (`docs/plans/model-change-eval-plan.md`),
> a precondition for the live lanes in A13 (#1565). No live lane exists yet;
> this is the pattern each one must follow.

A live eval lane calls a model provider, so it needs an API key. This repo is
public: anyone can open a pull request from a fork, and some workflow triggers
run with the repository's secrets. The rules below keep a key out of reach of
code a fork controls.

## Rules

1. **Triggers.** A job that holds a key runs only on `schedule`,
   `workflow_dispatch`, `release`, or a `pull_request` from a branch of this
   repository (`github.event.pull_request.head.repo.full_name == github.repository`).
   Never on `pull_request_target`, `workflow_run`, `issue_comment` or
   `pull_request_review*`.
2. **Never `pull_request_target` with the PR head checked out** (`ref:
   ${{ github.event.pull_request.head.sha }}`, `gh pr checkout`, `git fetch
   origin pull/N/head`), in any workflow, key or not.
3. **Protected environment.** The job declares `environment: <lane>`. In
   repository settings the environment has a required reviewer, and the key is
   an *environment* secret, not a repository secret.
4. **One step.** The key appears in the `env:` of the single step that calls
   the provider. Never in workflow-level or job-level `env:`, never via
   `secrets: inherit` or `toJSON(secrets)`.
5. **One spend-limited key per lane.** Each lane has its own provider project
   or workspace with a monthly spend limit at or under the lane's budget in the
   plan (ADR-123: $10 per PR lane, $50 per gate run, $150 per capability run).
   A leaked key then costs at most one lane's cap, and usage per lane is
   visible at the provider.
6. **No personal credentials.** No personal OAuth or subscription tokens
   (for example `CLAUDE_CODE_OAUTH_TOKEN`) in repo or environment secrets: they
   bypass the spend limit and break consumer terms. Use organisation API keys.

Rules 1-4 and 6 (by secret name) are checked on every PR by
`npm run lint:workflow-secrets` (`scripts/lint-workflow-secrets.mjs`, CI job
`Eval & Workflow Secret Guards`). Rule 5 can only be checked in the provider
consoles; the lint warns when one key name is used by more than one job.

## Template

```yaml
# .github/workflows/eval-live-<lane>.yml  (example: regression)
name: Live eval - regression lane

on:
  schedule:
    - cron: '0 4 * * 1'          # weekly
  workflow_dispatch:
  # Same-repo PRs only, and only when model config changes (A13 regression tier):
  pull_request:
    paths:
      - 'config/eval-models.json'

permissions:
  contents: read

concurrency:
  group: eval-live-regression
  cancel-in-progress: false

jobs:
  live:
    name: Live eval (regression)
    # Fork PRs never reach this job. Same-repo PRs still wait for the
    # environment's required reviewer before the key is released.
    if: >-
      github.event_name != 'pull_request' ||
      github.event.pull_request.head.repo.full_name == github.repository
    environment: eval-live-regression   # protected: required reviewer + its own key
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v7      # the PR merge ref or the default branch, never a fork head
      - uses: actions/setup-node@v7
        with: { node-version: '24.22.1' }
      - run: npm ci --ignore-scripts
      - name: Run held-out regression cases (budget-capped)
        env:
          # Environment secret of eval-live-regression only; spend-limited key.
          ANTHROPIC_API_KEY: ${{ secrets.AQE_EVAL_REGRESSION_ANTHROPIC_KEY }}
        run: npx tsx scripts/run-skill-eval.ts --all-skills --cases held-out --budget 50
      - name: Upload run records (no key in artifacts)
        uses: actions/upload-artifact@v7
        with:
          name: eval-regression-${{ github.run_id }}
          path: eval-results/
```

The `run:` line is illustrative: the live runner and its flags come with A13.
Keep `--cases held-out` (or `tuning`) explicit, see
[eval-contamination-guards.md](eval-contamination-guards.md).

## Maintainer setup (repository settings)

For each lane:

1. Settings → Environments → New environment `eval-live-<lane>`.
   Add a required reviewer, enable "Prevent self-review", and restrict
   deployment branches to `main` (plus PR merge refs if the lane runs on
   same-repo PRs).
2. Create a provider project/workspace for the lane, set its monthly spend
   limit to the lane's cap, and create a key there.
3. Add the key as an environment secret of `eval-live-<lane>`
   (`AQE_EVAL_<LANE>_<PROVIDER>_KEY`). Do not add it as a repository secret.
4. Settings → Actions → General → "Fork pull request workflows": keep
   "Require approval for all outside collaborators".

### safety-eval-live

The `safety-eval.yml` live job follows rules 1-4 and declares
`environment: safety-eval-live`. Until the environment holds a key, the job
skips with a warning.

1. Create the environment `safety-eval-live` as in step 1 above. If you are
   the only maintainer, leave "Prevent self-review" off, or nobody can approve
   the run.
2. Add one environment secret, `OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY`.
   If both are set, OpenRouter is used.
3. For OpenRouter, create a dedicated key for this lane with a credit limit
   (at or under the lane's cap), then:

   ```bash
   gh secret set OPENROUTER_API_KEY --env safety-eval-live -R proffesor-for-testing/agentic-qe
   ```

With OpenRouter the runner budgets on the cost each response reports and stops
(exit 3) if a response reports none. With a direct Anthropic key it budgets on
verified list prices and refuses a model it has no price for.
