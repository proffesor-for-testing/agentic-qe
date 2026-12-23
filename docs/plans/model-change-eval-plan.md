# Model-change evaluation plan for QE agents and skills

**Status:** Approved 2026-12-08
**Tracking:** see [Tracking](#tracking)

## Context

AQE ships skills (`.claude/skills/*/SKILL.md`) and `qe-*` agents that run on
whatever model the host is configured for. When that model changes (a new
release, a deprecation, a host upgrade, a different default), we currently
cannot say which skills or agents behave differently. The existing eval
tooling either tests a generic prompt instead of the skill, or produces
simulated output, and nothing compares a run against a stored per-model
baseline.

This plan describes the work needed to make model changes measurable and
gateable. It is written as a goal-oriented action plan: a goal state, the
current state, the actions that close the gap, and the cheapest ordering.

## Goal

When the model behind an AQE skill or `qe-*` agent changes, CI shows which
skills and agents behaved differently and by how much. It does this by running
the real skill or agent prompt against a pinned model, comparing the result
with a stored per-model baseline using paired statistics, and blocking the
change when a regression is significant.

### Success criteria

| # | Criterion | How it is measured |
|---|---|---|
| G1 | Every LLM-mode skill eval sends the **actual SKILL.md** to the model, not a generic prompt | Unit test: the prompt contains the skill body; no hard-coded accessibility text |
| G2 | Each `qe-*` agent has a behavioral eval suite: the top 10 by usage at first, all 53 later | `evals/` folder per agent, validated against the schema |
| G3 | Every live run records the served model ID, host, judge ID, commit, cost and **full transcript** | Versioned artefact; offline regrade reproduces the scores (#1467) |
| G4 | A **model-change gate**: k≥3 trials per case, pass@1 and pass^k, paired comparison against the baseline (McNemar exact or a Bayesian interval) | CI job fails on a significant drop; the report lists the cases that changed |
| G5 | Skill **triggering** evals (should-trigger and should-not-trigger prompts) per host and model | Rates of wrong triggers and missed triggers per skill |
| G6 | **With/without-skill uplift** per model | Shows skills that add nothing, or stop adding value, on a new model |
| G7 | Any LLM judge is pinned, from a different vendor than the model under test, calibrated (TPR/TNR on a human-labelled anchor set) and order-swapped per call | Calibration report; it is re-run whenever the judge changes |
| G8 | Three tiers: **smoke** (every PR, replayed transcripts, $0), **regression** (PRs that bump a model, with a budget cap), **capability** (weekly or manual) | Workflows exist; budget caps are enforced |
| G9 | Honest labels: "tier 3" means the eval passes **live** at the stored baseline, and no simulated runner can report a pass | Manifest is generated from results; the simulated path is removed |

## Current state

Verified on `main` at commit `b4dc973c` (2026-12-08).

- **Skill eval suites.** 58 skills (535 cases) have eval YAML files; 104 AQE
  skills exist in total. Only `qe-test-generation` has mutation-oracle cases,
  and 2 suites are command-mode (`qe-browser`, `qe-court`).
- **`aqe eval run` calls a real model but tests the wrong thing.**
  - `ParallelEvalRunner.buildPrompt()` (`src/validation/parallel-eval-runner.ts:521`)
    hard-codes an accessibility/WCAG prompt for **every** skill and never loads SKILL.md.
  - Grading is keyword regex plus a length/keyword heuristic, with one retry
    that hides flakiness (`retryFailedTests`, `src/validation/parallel-eval-runner.ts:452`).
  - History goes to the ReasoningBank `eval-runner.db` (`src/cli/commands/eval.ts:380`).
    There is no baseline file and no gate.
- **The CI eval job is simulated.** `produceSkillOutput()`
  (`scripts/run-skill-eval.ts:737`) builds its output from the test's own
  `must_contain`. `.github/workflows/skill-validation.yml:389` runs it only on
  manual dispatch; tier 3 in CI only means "an eval file exists".
- **Agents.** 53 `qe-*.md` agents with **no behavioral evals**, only ADR-107
  structural invariants.
- **Model identity is lost.** The claude-code provider maps model IDs to
  `opus`/`sonnet`/`haiku` aliases (`src/shared/llm/providers/claude-code.ts:265-270`),
  and `aqe eval run` takes one `--model` flag, so the YAML `models_to_test`
  field is ignored on that path.
- **Cost is not recorded.** The claude-code provider sets cost to $0
  (`src/shared/llm/providers/claude-code.ts:202` and `:214`). The codex
  provider reports `codex-default` instead of the served model
  (`src/shared/llm/providers/codex.ts:185`) and estimates tokens at about
  4 characters per token (`codex.ts:160`).
- **Reusable pieces already exist, but nothing connects them to skill evals:**
  - ADR-113 mutation oracle (`src/validation/oracle-eval.ts`)
  - anchor sets (`verification/anchors/*`, `src/validation/anchor-set.ts`)
  - `src/validation/paired-bootstrap.ts`, `version-comparator.ts`, `frontier-judge.ts`
  - ADR-123 budget caps
  - cognitum-qe-bench (fixture qualification, typed outcomes, v2/v3 reports, regrade)
  - the interaction benchmark (cross-vendor judge, pre-registered rubric)
- **Drift and bugs.**
  - `scripts/sync-agents-check.cjs:15` sets `REPO_ROOT` to the parent folder
    of the repo, so it always passes without checking anything.
  - `scripts/validate-tier3.cjs:22` hard-codes 3 skills.
  - The eval YAMLs are never checked against `skill-eval.schema.json`.
  - The two tier manifests disagree with the SKILL.md frontmatter.
- **Related open issues:** #1467 (offline regrade), #1470, #1496, #1497,
  #1503, #1511, #1524, #1526.

## Gap

The prompt is wrong, there is no agent coverage, grading is single-sample and
keyword-based, there are no stored transcripts or baselines, no statistical
comparison, no live CI lane, judges are not calibrated, and there are no
triggering or uplift measurements.

## Actions

Cost: S ≈ ≤1 day, M ≈ 2–4 days, L ≈ 1–2 weeks of engineering. Live spend is
listed separately under [Providers, cost and cadence](#providers-cost-and-cadence).
A17–A30 were added after review on 2026-12-07.

| ID | Action | Preconditions | Effects | Cost |
|---|---|---|---|---|
| A0 | **Honesty fixes.** Delete the simulated `produceSkillOutput` path or make it exit non-zero unless `--mock`, labelled as such in output. Fix `sync-agents-check.cjs` `REPO_ROOT`. Add a unit test validating all eval YAMLs against the schema. Generate the tier manifest from the frontmatter | — | No fake pass is possible; schema drift is caught (part of G9) | S |
| A1 | **Real prompt assembly.** Prompt = SKILL.md body (plus referenced files under a size cap) as system or skill context, plus the case input. Add a per-case `prompt_template` override. Test that the skill body is present | A0 | G1 | S |
| A2 | **Run record v1 (the eval artefact).** JSONL holding the requested and served model ID, host/provider, judge ID, commit SHA, skill/agent content hash, case ID, trial index, full transcript, tool calls, tokens, cost, latency and per-check verdicts. Stored under `eval-results/<suite>/<served-model>/<sha>.jsonl` and uploaded as a CI artefact | A1 | G3 (storage half); a base for #1467 | M |
| A3 | **Offline regrade** (`aqe eval regrade <run.jsonl>`). Re-applies the current graders to stored transcripts. Command-eval keeps full stdout/stderr under a byte cap with a digest (#1467) | A2 | G3; new graders or judges cost $0 to apply to old runs | S |
| A4 | **Grader upgrade.** Order: deterministic outcome checks (schema, file/command, mutation oracle) → structured-output checks → LLM rubric only for what's left. Drop the length/keyword "reasoning quality" heuristic. Each check returns pass, fail or unknown | A1 | Grading survives style changes across models | M |
| A5 | **Pin models.** Pin the exact model ID and keep alias resolution out of eval mode (fail if the served model ≠ requested). Honour `models_to_test` from the YAML. Add a `config/eval-models.json` matrix of host × model × role (subject/judge), with deprecation dates. Claude 5.x model IDs have no date suffix, so pinning means the exact ID plus a served-ID check plus a pinned host version (A19) | A2 | Model identity is exact and reproducible (part of G4) | S |
| A6 | **Repeated trials and statistics.** k trials (default 3, smoke 1); report pass@1, pass@k and pass^k. Paired comparison against the baseline per case: McNemar exact or mid-p when b+c<25, plus a Bayesian Beta interval on the pass-rate difference. Reuse `paired-bootstrap.ts`. Remove the auto-retry in eval mode | A2, A5 | G4 (statistics half) | M |
| A7 | **Baselines.** `aqe eval baseline --model X` stores a signed or hashed baseline per (suite, model, content hash). Baselines are refreshed only by an explicit PR | A6 | Something to compare a model change against | S |
| A8 | **Judge hardening.** Pinned judge from a different vendor than the subject, or a small mixed panel. Swap answer order per call. Isolated judge per rubric dimension with an "unknown" option. Human-labelled anchor set (30–50 items per rubric family) → TPR/TNR calibration report; re-calibrate when the judge ID changes. Fold in the #1497 fixes (instruction matches the hashed rubric) | A4 | G7 | M |
| A9 | **Skill triggering evals.** For each skill, 10–20 prompts (explicit, implicit, contextual, negative) in `evals/<skill>.trigger.yaml`. Run them through the real hosts (`claude -p --output-format stream-json`, `codex exec --json`) and detect from the transcript whether the skill was invoked | A2, A5 | G5 | M |
| A10 | **With/without-skill uplift.** The same cases run with no skill loaded. Report the paired difference per model, and flag skills with no measurable uplift | A6 | G6 | S (after A6) |
| A11 | **Agent eval harness.** Run a `qe-*.md` agent as the system prompt in a sandboxed fixture project via host headless mode. Grade outcomes: files produced, generated tests compile and kill mutants (ADR-113 oracle), findings match the seeded defects, tool policy respected. Clean environment per trial. Reuse cognitum-qe-bench's fixture qualification so a broken fixture can't count as a model regression | A2, A4, A6 | G2 (harness) | L |
| A12 | **Agent suites, wave 1.** The top 10 agents by usage or importance (e.g. qe-test-architect, qe-coverage-specialist, qe-security-scanner, qe-flaky-hunter, qe-code-reviewer, qe-mutation-tester, qe-quality-gate, qe-root-cause-analyzer, qe-requirements-validator, qe-contract-validator). 5–10 seeded-fixture tasks each | A11, A18, A26 | G2 (first 10) | L |
| A13 | **Tiered CI lanes.** **Smoke:** every PR touching skills or agents; replays stored transcripts plus schema checks; $0. **Regression:** PRs changing `config/eval-models.json`, the model registry or default models; live, budget-capped (ADR-123), k=3, gated against the baseline. **Capability:** weekly or manual; the full matrix including Haiku and cheaper lanes. Post a PR comment listing the cases that changed | A3, A6, A7, A17 | G4 gate, G8 | M |
| A14 | **Tier from evidence.** Tier 3 = passes the regression lane at the baseline on ≥1 pinned model. Tier 2 = has evals that pass live. The manifest is generated from results | A13 | G9 | S |
| A15 | **Model-bump playbook and dashboard.** A runbook for a new model: run the capability tier → diff report → refresh the baseline in a PR. Add a `docs/` page with per-model pass^k trends. Optionally an alert when pass^k drops more than a set threshold | A13 | Ongoing operability | S |
| A16 | **Remaining agents (wave 2) and suite upkeep.** Promote saturated capability cases into regression; retire 0%-pass cases (grader bugs) and contaminated ones | A12, A13 | G2 complete | L |
| A17 | **CI secret safety.** Live lanes run only on schedule, dispatch, or same-repo PRs behind a protected Environment with a required reviewer. Never use `pull_request_target` with the head checked out. Keys are scoped to a single step; one spend-limited API project per lane. No personal OAuth tokens in repo secrets | — | Fork PRs can't take keys; consumer terms respected | S |
| A18 | **Agent sandbox.** One container per trial with an egress allowlist. No API key in the agent's environment (hosts pass their environment to Bash), so use an auth proxy. Read-only repo mount; teardown after each trial | A11 | The agent under test can't leak credentials | M |
| A19 | **Pin host versions.** Record the claude/codex CLI versions in `eval-models.json` and turn auto-update off. Record host version, effort/reasoning level and served model ID. A host version bump counts as a model change | A5 | Fewer confounds in host lanes | S |
| A20 | **Data policy.** Synthetic or public fixtures only. Document each provider's retention and training terms. No free tiers for anything that isn't public | — | Privacy is explicit | S |
| A21 | **Contamination guard.** CI fails when eval inputs or expected strings overlap n-grams in SKILL.md or agent files. Canary strings in cases; hold out about 20% of cases | A0 | Skills can't be tuned to pass their own tests | S |
| A22 | **Cost attribution.** Keep `total_cost_usd` as a shadow cost (the claude-code provider sets cost to $0 today). Record cache read and write tokens; group calls so the skill prefix stays inside the cache TTL. Codex records the real model and usage instead of `codex-default` and the ~4 chars/token estimate | A2 | Real per-lane cost; budget caps mean something | S |
| A23 | **Version the eval schema.** `schema_version` field plus a migration script. Baseline keys include each case's content hash | A0, A7 | Suites can change safely | S |
| A24 | **Human review loop.** CODEOWNERS on `evals/` and `baselines/`. Read the transcript of every flagged case before refreshing a baseline; spot-check about 5% of passes | A13 | Graders are audited | S, ongoing |
| A25 | **Ownership.** An owner per suite family and a quarterly retire/promote review | A12 | Suites don't rot | S, ongoing |
| A26 | **Check MCP and tools** before each agent trial. A missing tool counts as env-error, not a model failure | A11 | Infra faults kept apart from regressions | S |
| A27 | **OS parity.** Monthly smoke and triggering runs on Linux, macOS and Windows. The live gate runs on Linux only | A9 | Catches host regressions that only appear on one OS | M |
| A28 | **Quota and 429 handling.** A 429 or exhausted quota is infra-inconclusive, never a fail. Runs resume from partial JSONL; subscription runs are scheduled across 5-hour windows | A2, A6 | Subscription lanes work in practice | S |
| A29 | **Gemini host lane.** Gemini CLI with an API key, or Antigravity CLI. The consumer Gemini CLI login route was retired on 2026-06-18 (third-party announcement, not re-verified here) | A9 | Host matrix matches reality | S |
| A30 | **Pre-registered power.** A minimum detectable effect per suite family; gate on pooled family counts; higher k for the top 10 skills | A6 | The gate can actually detect regressions | S |

Pairings: A5 is done together with A19, A22 alongside A2, and A28 alongside
A6. A17 is a precondition for any live CI lane (A13). A18 and A26 are
preconditions for A12.

## Phases (lowest-cost path, A* ordered)

1. **Phase 1: stop measuring the wrong thing.** A0 honesty fixes → A1 real
   prompt → A5 + A19 pin models and host versions. A20 data policy and A21
   contamination guard run alongside. About 1 week, $0 live spend.
2. **Phase 2: evidence you can re-score.** A2 + A22 run record with cost
   attribution → A3 offline regrade → A4 graders. About 1.5 weeks; one paid
   calibration run of about $5–20 within the budget cap.
3. **Phase 3: the gate.** A6 + A28 trials, statistics and quota handling →
   A30 pre-registered power → A7 baselines → A23 schema versioning → A17 CI
   secret safety → A13 CI lanes (smoke plus regression gate) → A14 tiers from
   evidence → A24 human review loop. After this phase, a model change on any
   of the 58 skill suites gets a pass/fail verdict.
4. **Phase 4: skills on different models.** A8 judge hardening in parallel
   with A9 triggering and A10 uplift; then A29 Gemini lane and A27 OS parity
   on top of A9.
5. **Phase 5: agents.** A11 agent harness → A18 sandbox + A26 tool checks →
   A12 wave 1 → A25 ownership → A15 playbook → A16 wave 2.

## Providers, cost and cadence

All prices are list prices seen on 2026-12-07 and will change. Anthropic
figures come from Anthropic's published pricing. OpenAI, Google, OpenRouter
and Vercel figures come from third-party pages and have not been verified
against an invoice. A22 replaces these estimates with recorded cost.

### Auth routes

| Route | Use for | Don't use for |
|---|---|---|
| Anthropic and OpenAI **API keys** (batch + prompt cache) | The model-change gate, capability tier, judge | — |
| Claude Max `claude -p`, ChatGPT `codex exec` (**subscriptions**) | Weekly drift checks and triggering evals through the real hosts, run by a maintainer locally or on a self-hosted runner | PR CI on a public repo, shared secrets, Agent SDK (Anthropic bars subscription OAuth there) |
| Gemini | API key only | Consumer login (retired 2026-06, unverified) |
| Ollama qwen3-coder (local) | $0 wiring checks and a baseline lane | Gating |
| OpenRouter / Vercel BYOK | Occasional wide exploratory sweeps (pin the provider) | Gating (provider routing varies; 5.5% credit fee, third-party figure) |

### Cost of one regression pass

About 1.6k calls (58 suites × about 9 cases × k=3), batch + cache:

- Sonnet 5.5 about $9.5, Opus 5.5 about $19 (Anthropic list prices).
- GPT-6.2 Sol about $9.5, GPT-6.2 Astra about $37 (third-party list prices, unverified).
- Haiku 5.5, Luna and Flash-Lite together about $3 (mixed; non-Anthropic parts unverified).

A broader estimate of $15–40 per model on a Sonnet-class model allows for
longer skill prompts; A2/A22 cost fields will confirm the real figure.

### Cadence

| Lane | When it runs | About $/month |
|---|---|---|
| Smoke (replay + schema) | Every PR touching skills, agents or evals | 0 |
| Affected-suite regression | PR changing a SKILL.md or eval YAML: changed suites, k=3, 1 model | ~10 |
| Model-change gate | `eval-models.json`, registry or default-model change: all suites, new model vs baseline | ~30 |
| Drift check | Weekly, plus any claude/codex CLI version bump; subscription hosts | 0 (quota) |
| Capability | New model release or deprecation notice, otherwise monthly; 5-model matrix | ~45 |
| Triggering | Change to a skill description, host bump, monthly | 0–70 |
| Uplift (no skill) | New model; quarterly | 10–25 |
| Judge calibration | Judge ID change; quarterly | ~2 |
| Agent suites | PR touching a `qe-*.md` (that agent); monthly full run | 160–460 |

There is no nightly full run: with pinned IDs it mostly re-measures noise.

- **Total:** about $100–250/month if subscriptions cover drift and
  triggering; about $250–450 if everything runs on APIs.
- **Caps (ADR-123):** $500/month hard cap, $10 per PR lane, $50 per gate run,
  $150 per capability run, $250 per full agent run, alert at 70%.

## Risks (replanning triggers)

- **Noise swamps real signal on small suites.** With about 9 cases per skill,
  McNemar can't reach p<0.05 when b+c<6. Fallback: gate on aggregates per
  suite family (A30), increase k, or add cases to the most-used skills first.
- **Hosts reshape prompts.** Claude Code and Codex rewrite skill loading, so a
  direct API run differs from a real-host run. Mitigation: A9/A11 run through
  the real hosts. The API-only lane is only a lower bound.
- **Judge drift or vendor outage.** Fall back to deterministic-only verdicts
  and mark the run "judge-inconclusive" (reuse `frontier-judge.ts`
  behaviour). Never pass by default.
- **Budget or API keys unavailable in CI.** The regression lane runs on a
  self-hosted or scheduled job with the key; PRs from forks get the smoke
  tier only (A17).
- **Model deprecations** (≥60-day notice). The A5 matrix tracks dates; a
  weekly job warns when fewer than 30 days remain.
- **Fixture or test-environment bugs** look like model regressions. Qualify
  fixtures before scoring (cognitum-qe-bench pattern, A11/A26) and read
  transcripts for every flagged case (A24).

## Fallback

If the live gate is too costly or too noisy, keep A0–A5 and the A13 smoke
lane. Run the regression tier only on model-bump PRs, with a reviewer reading
the diff report rather than a hard statistical gate. Adopt Inspect AI or
promptfoo as the runner behind the same run-record format if building
in-house stalls.

## Sources

- Anthropic, *Demystifying evals for AI agents*: outcome grading, capability
  vs regression suites, isolated trials, pass^k.
- Anthropic, *A statistical approach to model evals* (arXiv 2411.00640):
  standard errors, paired differences, power analysis.
- arXiv 2503.01747: Bayesian intervals for small eval sets.
- τ-bench (arXiv 2406.12045): pass^k.
- Anthropic skill-creator blog, and OpenAI *Testing Agent Skills with evals*:
  triggering evals, with/without-skill comparisons.
- SkillsBench (arXiv 2602.12670): uplift of curated skills.
- PoLL panel judges (arXiv 2404.18796); judge bias (arXiv 2406.07791,
  2410.21819).
- Inspect AI: epochs and offline `score`.
- Braintrust and promptfoo: baseline comparison and PR comments in CI.
- Anthropic model deprecation policy.
- Some 2026 figures on judge drift came only from search snippets and are
  unverified.

## Tracking

Parent tracking issue: #1543.

**Phase 1: stop measuring the wrong thing**

| Action | Issue |
|---|---|
| A0 | #1544 remove the simulated eval pass and fix silent drift checks |
| A1 | #1547 load SKILL.md into the eval prompt |
| A5 | #1553 pin exact model IDs in eval mode and honour models_to_test |
| A19 | #1554 pin and record claude/codex host versions for eval runs |
| A20 | #1546 document the data policy for eval fixtures and providers |
| A21 | #1548 guard eval cases against contamination from skill and agent text |

**Phase 2: evidence you can re-score**

| Action | Issue |
|---|---|
| A2 | #1549 write a versioned run record (JSONL) for every eval trial |
| A22 | #1550 record real cost and served model for claude-code and codex providers |
| A3 | #1551 regrade stored eval transcripts offline |
| A4 | #1552 replace keyword grading with outcome-first graders |

**Phase 3: the gate**

| Action | Issue |
|---|---|
| A6 | #1555 run k trials per case and compare against baseline with paired statistics |
| A28 | #1556 treat 429s and exhausted quota as inconclusive and resume partial runs |
| A30 | #1557 pre-register minimum detectable effect and gate on suite families |
| A7 | #1558 store per-model eval baselines and refresh them only by PR |
| A23 | #1559 version the eval schema and key baselines by case content hash |
| A17 | #1545 keep provider keys out of reach of untrusted PRs in live eval lanes |
| A13 | #1565 add smoke, regression and capability eval lanes in CI |
| A14 | #1566 derive trust tiers from live eval results |
| A24 | #1567 add human review for flagged eval cases and baseline refreshes |

**Phase 4: skills on different models**

| Action | Issue |
|---|---|
| A8 | #1560 pin, calibrate and order-swap the LLM judge |
| A9 | #1561 add skill triggering evals through the real hosts |
| A10 | #1562 measure with/without-skill uplift per model |
| A29 | #1563 add a Gemini host lane using API-key auth |
| A27 | #1564 run smoke and triggering evals on Linux, macOS and Windows monthly |

**Phase 5: agents**

| Action | Issue |
|---|---|
| A11 | #1569 build a sandboxed eval harness for qe-* agents |
| A18 | #1570 isolate agent eval trials in a credential-free sandbox |
| A26 | #1571 check MCP servers and tools before each agent eval trial |
| A12 | #1572 add eval suites for the first 10 qe-* agents |
| A25 | #1573 assign owners to eval suite families and review them quarterly |
| A15 | #1568 write the model-bump playbook and per-model trend page |
| A16 | #1574 cover the remaining qe-* agents and maintain suites |

Existing issues folded in: #1467 → A3 (#1551); #1497, #1511, #1524 → A8 (#1560); #1503 reuses A5–A7; #1496 → A4 (#1552) and A11 (#1569).
