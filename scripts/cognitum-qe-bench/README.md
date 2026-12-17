# Cognitum QE cost-Pareto benchmark

Measures, per quality-engineering task, the **cheapest way to achieve the goal**
against `api.cognitum.one`: for each task it compares three policies and reports
the quality-per-dollar Pareto pick, so tier routing (e.g. the qe-court model
table) is set by evidence, not guessed.

```
P1  always-cheap      cognitum-low  (worker key)   floor cost / floor quality
P2  always-frontier   cognitum-high (judge key)    ceiling quality / ceiling cost
P3  cheap + escalate  low, → high when the cheap attempt self-reports low
                      confidence (high tier ONLY as an advisor, when needed)
```

Cost is ground truth: the harness reads `price_usd` off each `x_cognitum`
receipt. A call without a price stays **unpriced** (`null`), never $0 (see
[Cost accounting](#cost-accounting-and-the-spend-ledger-1525)). Grading is QE-real — several tasks use **execution oracles** (a
generated test must pass on the correct impl and fail on a seeded mutant), which
is stronger than LLM-judged "predicted quality."

## Keys come from local config — never from code

The benchmark reads two keys from the environment. It never embeds or mints a
key. Set them one of two ways (an exported shell var always wins; `.env` fills
gaps):

**Option A — shell rc** (`~/.zshrc` or `~/.bashrc`):
```bash
export COG_QE_BENCH_WORKER_KEY=cog_...   # completions:low,mid  (no high)
export COG_QE_BENCH_JUDGE_KEY=cog_...    # completions:high,mid (advisor/judge)
```

**Option B — `.env`** in this directory (gitignored):
```bash
cp .env.example .env    # then fill in the two keys
```

`--mock` and projection modes need no keys.

## One-time key provisioning (owner only)

The two keys are minted **once** by an owner and then distributed to whoever runs
the benchmark (they put them in their own local config, above). Minting is a
separate step — NOT part of running the benchmark.

```bash
# dry-run (pure local, no creds) — preview exactly what will be written:
node mint-bench-keys.mjs --role worker --cap 5
node mint-bench-keys.mjs --role judge  --cap 5

# commit (needs firebase-admin + GOOGLE_CLOUD_PROJECT=cognitum-20260110 + ADC
# with Firestore write). Reveals the key ONCE — copy it into your local config:
node mint-bench-keys.mjs --role worker --cap 5 --commit
node mint-bench-keys.mjs --role judge  --cap 5 --commit
```

`mint-bench-keys.mjs` does a safe two-part write: a metered `subscriptions/`
doc first (so the key is hard-capped — a key with no subscription is admitted
*uncapped*), then the scope-split `api_keys/` doc. The worker key physically
lacks `completions:high`, so bulk work can never spend frontier money.

## Running

```bash
# 1. projection — count calls + estimate cost, no spend, no keys needed:
node run-bench.mjs --live                 # or --tasks test-generation,pr-severity

# 2. mock — full pipeline on synthetic data (validates the harness), no spend:
node run-bench.mjs --mock

# 3. live — real api.cognitum.one calls. Needs both keys. Gated by --max-cost
#    (aborts pre-flight if the projection exceeds it) and checks the cap again
#    before every call, P3 escalations included:
node run-bench.mjs --live --confirm --max-cost 5
```

Useful flags: `--tasks a,b` · `--samples N` · `--policies p1,p2,p3` ·
`--bar 0.8` (quality bar for the Pareto pick) · `--escalate-bar 0.7` (P3
self-confidence threshold) · `--out path.json` · `--keep-completions` (store each
row's completion text so the run can be regraded offline) · `--call-timeout
120000` (deadline for one provider call, in milliseconds; see below). Value flags take
their value as the next argument (`--max-cost 0.6`). The `--max-cost=0.6` form,
an unknown `--option`, a value flag without a value, and any stray argument make
the bench refuse to start (exit 1) before anything runs, so a mistyped cap can
never fall back to the default $5.

Also respects `AQE_MAX_BUDGET_USD` as a client-side ceiling (the lower of it and
`--max-cost` is the cap), on top of each key's server-side subscription cap —
defense in depth. An unset or empty `AQE_MAX_BUDGET_USD` means not set. A cap
of `0` (from either source) means "spend nothing": a live run refuses to start
and no call is made. Any other value that is not a finite number >= 0 (`abc`,
`NaN`, `-1`, `Infinity`), in either source, and a `--max-cost` with no value
(`--max-cost --live` does not take `--live` as the value), make the bench
refuse to start (exit 1) with a message naming the source, instead of running
uncapped. Abort and spend messages name the source of the effective cap.

## Output

Per-task tables (scored/qualified, pass%, $/task, $/quality, escalation%,
latency) + the Pareto pick, then a machine-readable payload after
`===BENCH_JSON===` and a `schemaVersion: cognitum-qe.v5` run-record written to
`docs/benchmarks/runs/`, with its spend ledger next to it
(`<run>.ledger.jsonl`). The schema mirrors ruflo's `docs/benchmarks/` shape so
runs drop straight into that analysis.

**Publishing the run-record (#1632).** The record is written to a temporary
file created exclusively in the destination's directory
(`.<name>.<pid>.<random>.tmp`), flushed, and renamed over the destination;
`wrote <path>` is printed only after the rename. So if the bench is killed or
crashes at any point, a reader of the destination (for example
`regrade.mjs --report`) sees the complete previous record, the complete new
one, or, on a fresh destination, no file at all, never a partly written
record. A kill before the rename can leave the `.tmp` file behind; it is
never the record and can be deleted. If the record can't be published (a
write or rename error), the bench prints `run-record NOT published to <path>`
with the reason on stderr and exits 1; the previous file at that path is
unchanged and the full record is still on stdout after `===BENCH_JSON===`. An
existing directory as the destination is refused before the run spends
anything. This covers process interruption only: the directory is not synced
after the rename, so durability across a power loss is not promised. Two runs
started with the same `--out` each publish a complete record and the last
rename wins; the record's `spend.runId` picks out its own entries in the
shared ledger.

Every v5 record carries its evidence (#1522, #1529, #1525, #1616):

- `benchmarkRevision` (git HEAD), `graders.mutation` (the test-generation grader
  revision, `mutation-identity-lifecycle.v3`) and, per task, `fixture.hash` plus a content
  hash per sample (fixture + reference suite + mutants + witnesses).
- Test-generation rows carry `dispositionCounts`, per-mutant `mutantOutcomes`
  (with the `registration` diagnostics below) and an `identity` summary: tests,
  valid (passed on the reference), eligible (valid with a stable identity),
  ambiguousValid and the identity issues.
- `counts`: `assigned = qualified + excluded + controls`. Excluded fixtures and
  equivalent controls spend **zero model calls** and are listed with a reason.
- Per policy: `qualified = scored + unavailable`, with `unavailableReasons`
  (`model_call_failed`, `call_timeout`, `runner_error`, `timeout`, `not_attempted:budget_cap`,
  ...). Costs of every attempted call are kept. A policy with zero scored rows
  has `quality: "unavailable"` and `passRate: null` — never 0 or 1.
- `paretoPick` compares policies on the **shared scored support** only;
  `status` is `inconclusive` (and each incomplete pair is marked) whenever a
  policy is missing a qualified sample.

- Costs: every call has a `role`, a `receipt` disposition and a `priceUsd`
  that is `null` when unknown; rows, policies and `overall` keep a known
  subtotal next to a total that is `null` when any call is unpriced. `spend`
  holds the ledger summary, see below.
- `replayContract` (per task, `version: "cognitum-qe.replay.v1"`): what an
  offline regrade must replay to stay comparable with this run — the
  `qualityBar`, the `policies`, the `assignedIds` and `qualifiedIds`, the
  content hash of every assigned fixture (`fixtureHashes`) and of the whole
  corpus (`fixtureSetHash`), a fingerprint of every completion the run graded
  (`completions[policy][sampleId]`, recorded with or without
  `--keep-completions`), the `sourceRevision` and the `scorer` identity
  (`{ id, passBar }`). See the regrade section below.

`lib/report.mjs` `readReport()` still reads archived `cognitum-qe.v1` records,
flagged `legacy: true`: their fixtures were not qualified and their
unavailable outcomes cannot be recovered. Archived `cognitum-qe.v2` records read
with `graders.mutation: "index-name"` and a note: their test-generation kills
used the pre-#1529 join, so regrade the completions before comparing.
Archived `cognitum-qe.v2` and `cognitum-qe.v3` records also get a note that they
stored a missing price receipt as $0, so their cost totals and cheapest-policy
picks may be wrong. `cognitum-qe.v4` records read as they are, with a note that
they carry no replay contract: a regrade derives it from their fixture hashes,
counts and quality bar.

## Cost accounting and the spend ledger (#1525)

**Unknown cost stays unknown.** Each call gets a receipt disposition:

| `receipt` | When | `priceUsd` |
|---|---|---|
| `priced` | the receipt has a price, including an explicit billed `0` | the price |
| `missing` | a successful response without `x_cognitum.price_usd` | `null` |
| `failed` | a failed or unreadable response without a price | `null` |
| `invalid` | a price that is negative, `NaN` or infinite | `null` |

A row with any unpriced call has `costUsd: null`, its `knownCostUsd` subtotal
and `unpricedCalls`. A policy's `totalCostUsd`, `avgCostUsd`, `usdPerQuality`
and `costPer1kPasses` are `null` when one of its rows is unpriced
(`costComplete: false`); `knownCostUsd` stays. The table prints `unpriced` and
the known subtotal. Unknown token counts are `null` too.

**The cheapest pick is never made from an unknown cost.** A priced policy is
named cheapest only when it costs less than every unpriced policy that also
clears the bar would cost from its known subtotal alone. Otherwise `paretoPick`
is `inconclusive` with `policy: null` and lists the unpriced policies in
`costIncomplete`; pass rates stay in `onSupport`. An explicit billed `0`
competes normally.

**The cap is checked before every call** in a live run: the candidate call,
the P3 escalation and a model-backed grader. A call is refused when:

- `allowance_unknown`: an earlier call is unpriced, so the remaining allowance
  can't be known;
- `cap_reached`: known spend is at or over the cap;
- `cap_would_exceed`: known spend plus a conservative estimate for this call
  (about 2 prompt characters per token and the full `maxTokens` completion, at
  the projection prices) is over the cap. The full `maxTokens` is what makes it
  a bound: a high-tier call on a 600-token task is estimated above $0.009, so it
  is refused when less than that is left. `--no-call-estimate` turns the
  estimate off; the cap is then checked only against spend already known, and a
  call can overrun it by its own price.

The estimate uses the projection prices (`PROJ_PRICE`) of the tier the bench
requests. If the server escalates a request to a pricier model, or real prices
rise above the projection, a call can cost more than estimated, so the run can
overshoot the cap by up to one call. That overrun is reported, and the key's
server-side subscription cap is the backstop.

**Every provider call has a deadline** (#1608): `--call-timeout <ms>`, default
`120000` (2 minutes). It covers the whole call — request, response headers and
body — and applies to candidate calls, P3 escalations and model-backed grader
calls alike. The value must be a whole number of milliseconds from 1 to
2147483647; anything else (`0`, `-5`, `1.5`, `30s`) refuses to start (exit 1).
A call that runs past the deadline is cut off and recorded in the spend ledger
with `receipt: "timeout"` and `priceUsd: null`: the request may have reached
the provider and been billed, so its cost is unknown, never $0. Its row is
unavailable with reason `call_timeout` (a grader call that times out does the
same to the row it was judging), `overall.timedOutCalls` and a note count the
timeouts, and, like any unpriced call, it makes the remaining allowance unknown,
so a live run stops further dispatch (`allowance_unknown`).

The first refusal stops all dispatch; `overall.stopReason` and a note say why,
and `overall.aborted` is true whenever `stopReason` is set.

One failed call is enough to stop a capped live run. A failed request (a 503,
a network error, an unreadable body) usually carries no price receipt, so it is
unpriced, and the allowance left is then unknown (`allowance_unknown`). This is
deliberate: the bench can't tell whether the provider billed the failed call.
A refused first call leaves the sample `not_attempted:budget_cap`. A refused P3
escalation keeps the cheap call as a partial row: `scored: false`, reason
`budget_stop`, its cost kept, so it is outside every pass-rate denominator. A
call's price is only known after it returns, so one call can cross the cap;
`overall.overrunUsd` reports by how much. The key's server-side subscription
cap is the hard ceiling. A model-backed grader call refused by the budget makes
its row `budget_stop` too, whatever the grader returned, so no verdict is made
from an incomplete judgment.

**Ledger.** Every admitted call is appended to `<run>.ledger.jsonl` twice.
First a `kind: "dispatch"` entry, written before the request leaves, with
`runId`, `task`, `policy`, `sampleId`, `role`, `tier`, the pre-call estimate
and the known spend so far. If the process dies mid-request, this entry is the
trace of a request that may have been billed: a `dispatch` with no matching
`call` (`spend.inFlight` counts them in-process). Then, when the request returns
or throws, a `kind: "call"` entry with its `dispatchSeq` and `runId`, `task`, `policy`, `sampleId`, `role`
(`candidate`, `escalation` or `grader`), `tier`, `model`, `requestId`, token
counts, `priceUsd`, `receipt`, the running known spend and `overrun`. A refusal
is a `kind: "refused"` entry with its reason and estimate. The run ends with a
`kind: "close"` entry: the totals, the stop reason, the overrun and a
reconciliation of the ledger against the calls in the rows (`reconciled.ok`).
The run-record carries the same entries under `spend`. If an append fails
mid-run, the bench prints a warning to stderr and keeps going; the run-record's
`spend.entries` still has every entry. If the ledger can't be created at all,
the bench refuses to start. Each run has a unique `runId` (millisecond timestamp
plus 48 random bits), so reusing `--out`, or two runs started at the same moment,
append a second run to the same ledger file, told apart by `runId` (`seq`
restarts at 1). When `reconciled.ok` is false (a call billed outside any row),
the CLI prints `MISMATCH` and the run-record gets a note. Grader calls are
attributed to the row as `graderCalls` / `graderCostUsd`, separate from the
policy's inference cost; none of the shipped tasks uses a model grader yet.

## Mutation oracles: qualification and outcomes (#1522)

Before any model call, `lib/qualify.mjs` executes each curated mutation fixture:
the reference suite must be non-empty and pass, and every scored mutant needs a
reviewed **witness** (a one-assertion test of a documented behaviour) that
passes on the reference and fails on the mutant. Intentional equivalent mutants
are tagged `equivalent: true` and kept as controls with an `agreement` test.

All untrusted test code runs through `lib/execute.mjs`, which reports where a
child stopped. A mutant is **killed** only when a valid test, executed against
it, fails (an assertion, or an exception inside the test body). Malformed
mutants and setup errors (`invalid_fixture`), suites that crash outside a test
or lose their results (`runner_error`), and `timeout` earn no credit. An empty
suite is never a pass. A generated suite that is malformed on the known-good
reference is scored as the model's failure (`invalid_suite`); a grader-side
fault on the reference makes the row unavailable instead.

### Same test, same credit (#1529)

A generated suite can register a different test under the same name depending
on how the implementation behaves, so registration index and name cannot tie a
mutant failure to a test that passed on the reference. The harness records the
provenance of every registration: the call site in the test file, the callback
source, the `test.each` row, a snapshot of the outside variables the callback
reads, and the active `beforeEach` hooks with their own snapshots.
`lib/identity.mjs` decides, with the TypeScript checker, what a callback may read:

- **Static**: the implementation's bindings (frozen; a property may only be
  read as a method call), harness globals, standard builtins, primitive
  constants, and helpers whose own reads are static and that are only ever
  called, never written, aliased or passed as a value: function declarations,
  function constants, aliases such as `const fn = total`, and method-only
  classes without `extends` whose `this` is only an instance.
- **Snapshotted**: any other outside variable, such as fixture constants, loop
  variables, `let` state set by a hook, or destructured bindings. The grader adds a
  branded probe argument to the registering call, and the harness stores a strict
  copy of the values (plain arrays and objects only, no proxies, accessors or
  extra array properties) as part of the identity. A value that is not plain
  data, or an async test that reads snapshotted data, cannot be identified.
- **Never allowed**: `this`, `super`, `arguments` or `new.target` that the
  callback doesn't bind itself, `import()`, `import.meta`, `.constructor`, the
  `RegExp` legacy statics (`RegExp.$1`...), and any other global. A suite that
  uses `eval`, `Function` or a harness-reserved name (`__aqe…`, `__h…`) is not
  analysable at all; the inserted probe gets a fresh random name per suite.

The identity must be unique, and the case must pass in **two** reference runs.
The second run costs one extra child per graded suite. Analysis fails closed:
a parser error, an AST deeper than 256 levels, or any exception makes nothing
identifiable.

The child run is hardened too:

- A declarations-only implementation is loaded as `const` bindings, so the suite
  can't reassign it. A suite that writes one, or an implementation with other
  top-level statements, is not identifiable.
- `Math.random` is a fixed-seed generator per test, `Date` is frozen,
  `setTimeout` runs on a virtual clock, the `RegExp` legacy statics are reset
  before each test, and the `Function` constructors can't be reached through
  `.constructor`.
- Stack traces carry no paths, harness frames or implementation positions
  (`Error.prepareStackTrace` is frozen), and `Function.prototype.toString` hides
  the source of the implementation and the harness.
- Harness internals have per-run random names. Exactly one results line is
  accepted, and it must carry a nonce that the harness reads from stdin before
  any other code runs.
- Suite code can't rewrite the per-test records (#1578). The harness keeps them
  in its own null-prototype structures, calls built-ins only through copies taken
  before the suite loads, settles test promises through the captured
  `Promise.prototype.then`, and builds the results line by hand. A suite-defined
  `toJSON` or a patched `Array.prototype` or `Promise.prototype` method never
  sees a record. Tests run in their async context through captured
  `AsyncLocalStorage` methods, and the assertion helpers call no built-in a suite
  can replace. `toEqual`/`deepEqual` compare with the semantics `JSON.stringify`
  had, but they never call `toJSON` or a getter. Comparing a `Proxy` or an object
  with an enumerable accessor property fails the assertion.
- The child's environment holds only `PATH`, a private temp directory (also its
  cwd) and, on Windows, `SystemRoot`/`windir`; never the benchmark keys. Exported
  test names are stripped of control characters and cut to 120 characters.

A mutant is `killed` only when a reference-passing case with a stable identity
is matched exactly in the mutant run and fails there. Otherwise:

| Disposition | When | Credit |
|---|---|---|
| `unmatched_registration` | a reference-passing case is missing from the mutant run, or a stable case that never ran on the reference fails | none |
| `ambiguous_registration` | the only failures are in cases without a stable identity, or no reference-passing case has one | none |
| `survived` | every identified case matched and passed, and nothing else failed | none |

How these rows count:

- **Quality.** Unmatched and ambiguous mutants earn no kill, so they lower the
  row's mutation score exactly like `survived`.
- **Scored support.** They are limitations of the submitted suite, so the row
  stays `scored: true` and remains in the shared support. Only grader or runner
  infrastructure faults make a row unavailable.
- **Denominator.** The qualified-mutant denominator is fixed before any model
  call and never changes: `score = killed / qualified mutants`.

**Lifecycle hooks (#1542).** The harness runs one hook: a synchronous,
`describe`-scoped `beforeEach`. A suite that uses `afterEach`, `beforeAll`,
`afterAll`, or async setup (a `beforeEach` that returns a promise or uses its
`done` callback) gets the row outcome `unsupported_lifecycle`. A `beforeEach`
may declare a parameter it never uses, such as a vitest context. A
`(done) => { ... }` hook that never calls `done` therefore runs as plain
synchronous setup and keeps its credit, where jest would time out. The outcome
covers nested, aliased and never-executed uses too, and a hook in the suite
text decides the row even if the suite times out or crashes its own reference
run. The row stays `scored: true` with zero validity and zero kills, and its
`lifecycle` field names each hook and where it was found. Each policy reports
an `unsupportedLifecycle` count next to its `assigned` rows. In `regrade.mjs`
the legacy column runs without this gate, so the rows it changed show up. A gated
row has no per-mutant outcomes, so it appears in `outcomeTransitions` (for
example `scored→unsupported_lifecycle`) and in `unsupportedLifecycle`, never in
the per-mutant `transitions`. A suite that replaces the harness's output
primitive (`fs.writeSync`), or that sets a `Promise` species that breaks the
harness's captured `then`, is reported as `tampered` and scored as an invalid
suite. Output past the child's buffer (ENOBUFS) is a suite fault too. The
prompt states this subset, and the grader revision is
`mutation-identity-lifecycle.v3`.

This is not a security sandbox. Known gaps, tracked in #1532: a suite can still
pass data through mutable builtins (`Object.assign(Math, ...)`) or prototype
pollution, and it can use `node:fs` (for example to count runs, or to read its
own module and learn the harness's private names; #1579 tracks moving result
observation out of the suite's process). Closures over
function values, such as a loop over witness functions, and helpers passed as
values still earn no credit.

Regrade frozen completions offline (no model calls) to compare the pre-#1529
index+name join with the identity join on the same child executions:

```bash
node scripts/cognitum-qe-bench/regrade.mjs                    # built-in frozen set
node scripts/cognitum-qe-bench/regrade.mjs --report run.json  # a run made with --keep-completions
node scripts/cognitum-qe-bench/regrade.mjs --report run.json --exploratory  # replay a drifted run anyway
```

It prints changed dispositions, scored rows, the qualified-mutant denominators
and the shared-support Pareto pick under both graders.

The comparison unit is one row per policy and qualified sample (#1536). Before
any completion executes, both `--completions` and `--report` input is checked:
a repeated policy/sample row, whether an exact copy or a conflicting one,
rejects the whole input (exit 2) with a diagnostic naming the policy, the sample
and the row positions, and no pick is made. Rows without a policy are still
graded for diagnostics but never enter the comparison. A `--completions` row
without a numeric `costUsd` is unpriced, so it can't be named the cheapest
policy clearing the bar (#1525); the built-in frozen set is billed $0 because
no model produced it. The pick reports its `reason` and `costIncomplete` when
it is withheld. A `costUsd` or `knownCostUsd` that is not a finite number >= 0
(negative, text) in `--completions` or `--report` input is read as unpriced,
with a warning on stderr naming the row, as in the bench's ledger. A `--report` record older than `cognitum-qe.v4` stored a missing
receipt as $0, so its row costs are read as unpriced lower bounds
(`costUsd: null`, `knownCostUsd` = the stored value) and the CLI prints a
warning on stderr; no cheapest policy is named from them. `paretoPick` itself
returns `inconclusive` with no policy when a policy has two scored rows for one
sample.

**A `--report` is replayed under the run's own comparison contract (#1616).**
The regrade reads the record's `replayContract` (v5), or derives one from a v4
record's quality bar, per-sample fixture hashes, excluded and control lists and
qualified count, and checks that they add up. Before any completion executes it
checks, with the current qualification routine, that every recorded qualified
fixture still exists (`fixture_missing`), has the recorded content hash
(`fixture_hash_mismatch`) and still qualifies (`fixture_not_qualified`), and
that each stored completion matches its recorded fingerprint
(`completion_fingerprint_mismatch`). Then:

- `comparison.status: "verified"`: the replay runs on the recorded qualified
  set with the recorded quality bar and pass bar. The recorded set is the
  denominator. A completion missing from the record reduces support and is
  listed in `summary.missingCompletions`, but stays in the denominator. A policy
  with no completions keeps its place with zero support. `summary.pick.recorded`
  is the run's own pick, next to the replayed `legacy` and `current` ones.
- `drifted` (fixture evidence changed) or `inconsistent` (metadata that does
  not add up, a row outside the recorded set, an edited completion): exit 3
  and a JSON `{ status: "contract_mismatch", comparison }` with the
  diagnostics. Nothing is executed and no pick is made.
- `unverified` (a record without the metadata): the rows are replayed on
  today's corpus for per-row diagnostics. Both picks are
  `{ status: "withheld", policy: null }`.
- `--exploratory` replays a drifted, inconsistent or unverified record on the
  effective contract: the recorded fixtures that still exist and qualify, or
  today's corpus when nothing was recorded. It shows `comparison.recorded`
  next to `comparison.effective`. Its picks have `status: "exploratory"` (the
  computed one is in `computedStatus`) and `comparable: false`. They are never
  a comparable decision.

`comparison.effective.scorers` names the recorded scorer next to the legacy
and current joins, and `rescoring` is true when the recorded scorer differs
from the current one. Both joins grade the same identified rows. A replay
re-executes the stored completions on today's harness: it compares scoring
rules over the same evidence (`comparison.kind: "rescore-same-evidence"`). It
does not reproduce the historical runtime. A `--completions` file or the
built-in set has no recorded run behind it: `comparison.status: "ad_hoc"`, on
today's corpus at the 0.8 bar.

## Tasks (v1)

| Task | Oracle | Provenance |
|------|--------|-----------|
| test-generation | mutation score of the generated suite over witnessed mutants | execution (strongest) |
| mutation-adequacy | predict kill/survive; gold derived by running the qualified suite | execution |
| security-triage | labeled: exploitable / false-positive / needs-review | labeled |
| pr-severity | labeled: blocker / major / minor | labeled |
| flaky-diagnosis | labeled: timing / order / env / network / randomness | labeled |
| adversarial-review | labeled SHIP/BLOCK on clean vs seeded-bug deliveries | labeled |
| coverage-gap | structural: name the uncovered branch | structural (proxy) |

Fixtures are small curated v1 seed sets (5–6 items/task) — enough to establish
the Pareto shape; grow them for tighter statistics. A benchmark "task" maps onto
an "agent type," so per-task cost aligns with the spend ledger's ADR-124 M2.3
per-agent attribution if the harness is ever routed through `ProviderManager`.
