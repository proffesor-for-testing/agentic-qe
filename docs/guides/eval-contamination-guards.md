# Eval contamination guards

> Issue #1548 · eval plan action A21 (`docs/plans/model-change-eval-plan.md`)

A skill eval only measures something if the skill cannot pass it by echoing
itself. The eval prompt puts SKILL.md (and the files it references) in front of
the model, so a case whose input or expected strings were copied from that text
can be "solved" by copying them back. Three deterministic checks guard against
that. They run in CI on every PR (`Eval & Workflow Secret Guards` job in
`.github/workflows/optimized-ci.yml`):

```bash
npm run verify:eval-guards                                  # what CI runs
npx tsx scripts/check-eval-guards.ts --report               # plus the overlap distribution
npx tsx scripts/check-eval-guards.ts --report --n 4,5,6,8   # compare n-gram lengths
```

## 1. N-gram overlap

For each model-graded case in `.claude/skills/<skill>/evals/*.yaml`, the check
takes every string under `input` and `expected_output`, lower-cases it, drops
punctuation, and cuts it into word 5-grams (n-grams never span two strings).
The reference text is:

- the skill's `SKILL.md` (frontmatter included),
- every file SKILL.md references (the same resolution the eval prompt uses,
  `src/validation/skill-eval-references.ts`),
- every qe-* agent named in the suite's `mcp_integration.target_agents`.

A case fails when **at least 25% of its distinct 5-grams occur in the reference
text and it shares at least 3 of them**. Command-mode suites (`input.command`,
run by `src/validation/command-eval-runner.ts`) are skipped: they execute a
script, not a model, and name the skill's own scripts by design.

Settings live in `config/eval-contamination-baseline.json`. They were chosen
from the corpus measured on 2026-12-21 (511 model-graded cases in 56 suites):

| n | p50 | p90 | p95 | p99 | cases >= 25% with >= 3 shared |
|---|-----|-----|-----|-----|-------------------------------|
| 4 | 0%  | 3.0% | 10.5% | 46.9% | 5 |
| 5 | 0%  | 0%   | 2.9%  | 33.3% | 4 |
| 6 | 0%  | 0%   | 0%    | 15.8% | 4 |
| 8 | 0%  | 0%   | 0%    | 7.7%  | 3 |

At n=5, 475 of 511 cases share no 5-gram at all. The four cases over 25% are
real copies (a test snippet from SKILL.md, a PoC curl command from SKILL.md and
the agent file, a service chain from a SKILL.md example); the highest case
under the line is 20.0%, so the threshold sits in a gap. Shorter n-grams
(n=4) put three times as many cases above zero overlap (68 vs 36) on common
domain phrases; at n=6 the copied service chain sits exactly on the line, and
at n=8 it drops to 10% and is missed.

### Baseline

Cases that were already over the threshold when the guard landed are listed in
`config/eval-contamination-baseline.json` with their ratio and the reason. They
are known contamination, not exceptions: rewrite each in fresh words and remove
its entry. The check fails when an unlisted case goes over the threshold, and
also when a listed case drops under it, so the list can only shrink. Do not
raise the threshold to make a new case pass.

## 2. Canary

Every suite has a top-level `canary` (`aqe-eval-canary:<uuid v4>`), declared in
`skill-eval.schema.json`. The check requires one in every eval file in every
skill tree (`.claude/skills`, `assets/skills`, `plugins/*/skills`), the same
value in all mirror copies of a suite, a different value per suite, and that
it appears in no skill or agent text outside `evals/` directories.

A model output that contains a suite's canary means the eval file reached the
model (leaked into the prompt, or into training data).
`containsCanary(output, canary)` in `src/validation/eval-contamination.ts`
is the check for live runners.

New suite? Run `npx tsx scripts/check-eval-guards.ts --write-canaries`; it adds
a canary after the `version:` line of any eval file that has none, reusing the
canonical copy's value for mirrors.

## 3. Held-out split

`config/eval-holdout.json` records, per suite, which cases are held out (about
20%) and which are for tuning. Initial assignment ranks case ids by
`sha256("<skill>:<case id>")`; after that, **assignments never move**: a case
that was held out stays held out, and a case you tuned against can never be
scored as unseen. New cases are assigned by the same rank until the suite is
back at its target.

```bash
npx tsx scripts/check-eval-guards.ts --update-holdout        # after adding or removing cases
npx tsx scripts/run-skill-eval.ts --skill <name> --cases tuning    # day-to-day tuning runs
npx tsx scripts/run-skill-eval.ts --skill <name> --cases held-out  # release / model-change gate only
```

Use `--cases tuning` for any run whose results feed back into SKILL.md,
prompt or case edits. Other runners can call `selectCasesForMode()` from
`src/validation/eval-contamination.ts`. The check fails when a suite has no
recorded split, or the split lists cases that no longer exist or misses new
ones.
