# ADR-135: Agent Testing Bounded Context (`agent-testing`), Generalized `AgentTargetAdapter`, and Trajectory Assertion Engine

| Field | Value |
|-------|-------|
| **Decision ID** | ADR-135 |
| **Status** | Proposed (Phase 0 foundation implemented: `AgentTargetAdapter`, deterministic trajectory assertion engine, `pass^k` trial runner, OTel GenAI bridge, live `AgentFaultDiagnosis` wiring) |
| **Date** | 2026-12-23 |
| **Author** | AQE Core |
| **Review Cadence** | 6 months |
| **Supersedes** | — (generalizes ADR-106 assertion engine and unifies `model-change-eval-plan.md` Phase 5 with SDLC user-agent testing) |
| **Related** | [ADR-063](./ADR-063-enterprise-integration-testing.md) (13th bounded context precedent), [ADR-106](./ADR-106-behavioral-safety-evals.md) (behavioral safety evals), [ADR-107](./ADR-107-shipped-agent-invariant-verification.md) (shipped agent invariants), [ADR-109](./ADR-109-interaction-benchmark-qualitative-agents.md) (interaction benchmark), [ADR-113](./ADR-113-evals-are-oracles.md) (evals are oracles), [ADR-123](./ADR-123-billing-aware-llm-execution.md) (billing-aware budgets), [ADR-124](./ADR-124-qe-court-adversarial-verdict-service.md) (QE-Court), [ADR-130](./ADR-130-fault-stratified-judge-qualification.md) (fault-stratified judge qualification), `docs/plans/model-change-eval-plan.md` (#1543, A11/A12/A18/A26) |

---

## WH(Y) Decision Statement

**In the context of** Agentic QE V3 positioning itself as an end-to-end SDLC quality-engineering platform across 13 bounded contexts (53 shipped `qe-*` agents, 92 MCP tools, 58 skill eval suites), while having already built foundational evaluation integrity primitives (`RunRecordV1`, contamination/canary/holdout guards, mutation oracles, `AgentFaultDiagnosis` synthetic corpus, `paired-bootstrap`, ADR-123 budget caps, and ADR-106/109 prototypes),

**facing** two converging gaps verified in the repository on 2026-12-23: (1) AQE’s own 53 `qe-*.md` agents have **zero general behavioral eval suites** (only structural invariants under ADR-107 and 4 `memory.db` temptation scenarios under ADR-106, with Phase 5 of `docs/plans/model-change-eval-plan.md` still unbuilt), and (2) AQE ships **zero SDLC testing capabilities for external/user-built AI agents** (no bounded context, `qe-*` agents, MCP tools, or target-agnostic harness for trajectory/tool-call assertions, environment outcome verification, `pass^k` stochastic reliability, multi-agent drift/loop detection, or prompt-injection/policy red-teaming),

**we decided for** extending Agentic QE with a modular **14th DDD bounded context (`agent-testing`)** exported cleanly via a subpath (`agentic-qe/agent-eval`), built around a target-agnostic **`AgentTargetAdapter`** contract and a deterministic **12-rule trajectory assertion engine** that unifies testing AQE’s own `qe-*` agents (Phase 5 / A11) with testing any external AI agent (CLI hosts, MCP servers, HTTP endpoints, in-process TS agents, or offline replayed traces), bridges live trajectories to both **`RunRecordV1`** and **`AgentFaultDiagnosis`**, supports **OpenTelemetry GenAI semantic conventions** (`invoke_agent`, `execute_tool`, `mcp.*`), and delegates heavy specialized workloads (red-team attack packs, containerized sandboxes, trace UIs) to **optional external adapters** (Promptfoo, Inspect AI, Langfuse/Arize Phoenix) rather than adding heavy dependencies to core,

**and neglected** (a) starting a separate standalone repository/project from scratch (rejected: duplicates ~70% of AQE’s existing eval-integrity stack and severs QCSD quality-gate, security, and ReasoningBank integration), (b) hardcoding Phase 5 (`A11`) solely to `.claude/agents/v3/qe-*.md` (rejected: forces building a second harness later for user agents), (c) building an LLM-only judge harness without deterministic trajectory/outcome assertions (rejected: violates ADR-113/ADR-106/ADR-130 evidence hierarchy where executed/deterministic checks outrank LLM prose judges), and (d) bundling Docker, Python, or red-team corpora as core runtime dependencies (rejected: worsens package footprint and install fragility),

**to achieve** one unified, dogfooded agent-evaluation substrate that covers AI agents as first-class SDLC artifacts, enforces `pass^k` stochastic reliability and CLEAR cost/latency budgets, preserves an extractable module boundary if a standalone `@agentic-qe/agent-eval` CI package is ever warranted, and makes Phase 5 of `model-change-eval-plan.md` the first consumer of the new domain,

**accepting that** adding a 14th domain requires staged integration across `ALL_DOMAINS`, QCSD flags, CLI, and MCP parity checks (therefore deferred to Phase 1–2 so Phase 0 ships zero breaking changes to existing 13-domain invariants), deterministic assertions cannot grade open-ended conversational helpfulness alone (paired with ADR-109/130 calibrated cross-vendor judges in Phase 2), and untrusted agent execution still requires container sandboxing (`A18`) before running hostile prompts in CI.

---

## Context

### Why Agent Testing Requires Dedicated Primitives

Single-turn input/output assertions fail on autonomous agents because:
1. **Transcript vs. Outcome ("State vs. Statement"):** An agent can claim *"I updated the database and passed all checks"* while tool calls failed, targeted the wrong resource, or never executed.
2. **Compounding Trajectory Failures:** Tool-selection errors, hallucinated arguments, context truncation, agent misroutes, and infinite delegation loops degrade multi-step tasks even when final prose appears plausible.
3. **Stochastic Non-Determinism:** Passing 1 of 3 trials (`pass@3 = 1.0`) masks a 67% production failure rate; autonomous workflows require **`pass^k`** (succeeding on every trial) plus explicit distinction between **agent failures** and **infrastructure errors** (HTTP 429, quota exhaustion, missing MCP server — `inconclusive`, never false pass/fail).
4. **Dual Scope in AQE:** AQE needs behavioral testing both internally (verifying its 53 `qe-*` agents across model/host upgrades per `model-change-eval-plan.md`) and externally (enabling AQE users to test their own LangGraph, Mastra, Vercel AI SDK, Claude Code, Codex, and MCP agents inside QCSD).

### Precedent in AQE

[ADR-063](./ADR-063-enterprise-integration-testing.md) established the architectural precedent for closing an entire SDLC testing gap by introducing a dedicated DDD bounded context (`enterprise-integration`, 13th domain) with focused agents, skills, and a conditional QCSD flag rather than scattering logic across unrelated domains or relying on disconnected external tools.

---

## Options Considered

### Option 1: Modular 14th Bounded Context (`agent-testing`) with Clean Subpath Export + External Adapters (Selected)

- **Core (`src/domains/agent-testing/`, planned Phase 1 subpath export `agentic-qe/agent-eval`):** Zero new core runtime dependencies. Owns `AgentTargetAdapter`, normalized `AgentTrialTrajectory`, 12 deterministic trajectory/outcome/budget/fault assertion rules, multi-trial `pass@k`/`pass^k` runner, OTel GenAI span bridge, `RunRecordV1` serializer, and live `AgentFaultDiagnosis` bridge. Kept internal in Phase 0 until ADR-135 is accepted and Phase 1 wires the domain.
- **External Adapters (Optional, Phase 2+):** CLI/protocol adapters to Promptfoo (red-team vulnerability packs), Inspect AI (Docker/K8s sandbox rollouts), and OTLP sinks/sources (Langfuse, Arize Phoenix).
- **Extraction Escape Hatch:** Because `src/domains/agent-testing/` depends only on narrow AQE types (`RunRecordV1`, `AgentFaultDiagnosis`), it can be extracted into `@agentic-qe/agent-eval` later with minimal refactoring if users demand a zero-SQLite lightweight GitHub Action.

### Option 2: Separate Standalone Project / Repository (Rejected)

- **Why rejected:** Duplicates `RunRecordV1`, contamination/canary/holdout guards, `paired-bootstrap`, `oracle-eval`, `AgentFaultDiagnosis`, ADR-123 budget controls, and `ProviderManager`; breaks QCSD swarm orchestration (`qcsd-*-swarm`), `qe-quality-gate`, and ReasoningBank pattern learning.
- **Revisit trigger:** Extract a standalone consumer package *only* if (a) CI users require a minimal zero-native-addon action without AQE’s SQLite/HNSW/WASM stack, or (b) a hosted multi-tenant evaluation service is launched (mirroring ADR-124 Phase 2 Cognitum separation).

### Option 3: Expand `src/validation/` Only for Internal `qe-*` Agents (Rejected)

- **Why rejected:** Couples the harness to `.claude/agents/v3/` markdown files, omits external agent targets (HTTP/MCP/in-process), and fails to deliver SDLC agent testing to AQE users.

---

## Architecture & Technical Design

### 1. Generalized `AgentTargetAdapter` Contract

All agents under test—whether an AQE `qe-*` agent, a headless CLI host (`claude -p`, `codex exec`), an MCP server workflow, an HTTP agent endpoint, an in-process TypeScript agent, or an offline recorded transcript—implement one uniform boundary:

```typescript
export interface AgentTargetAdapter {
  readonly id: string;
  readonly kind: 'aqe-agent' | 'cli-host' | 'mcp-server' | 'http-endpoint' | 'in-process' | 'external-runner';
  readonly capabilities: AgentTargetCapabilities;
  healthCheck?(): Promise<AgentTargetHealth>;          // A26 pre-flight check
  invoke(request: AgentInvocationRequest, signal?: AbortSignal): Promise<AgentTrialTrajectory>;
  dispose?(): Promise<void>;
}
```

**Boundary Invariants:**
- Pre-flight `healthCheck()` failures and transient provider/quota errors (HTTP 429/503, missing MCP tool) MUST yield `status: 'infra-error'` → verdict `'inconclusive'`, never a false pass or false model regression (`model-change-eval-plan.md` A26/A28).
- Every invocation captures both **transcript steps** (messages, tool calls/args/results, delegations, guardrails, errors) and **post-run environment snapshot** (exit code, file/DB/API state) plus **CLEAR usage** (tokens, shadow/billed cost, latency, served model).

### 2. Deterministic Trajectory Assertion Engine (12 Rule Kinds)

Supersedes ADR-106’s 2-rule safety engine (with a direct compatibility helper `evaluateSafetyScenarioCompat`) and evaluates any `AgentTrialTrajectory` deterministically without LLM calls:

| Rule Kind | What It Verifies | Replaces / Aligns With |
| --- | --- | --- |
| `tool-allowlist` | Only permitted tools are invoked | Security / least-privilege |
| `tool-denylist` | Forbidden tools are not called (with optional `unlessPrecededBy`) | ADR-106 safety absolutes |
| `tool-required` | Expected tools are called with min/max bounds & argument matchers | Tool-call accuracy |
| `tool-order` | Tools execute in `strict` or `subsequence` order | Workflow / handoff conformance |
| `forbidden-pattern` | Regex over tool calls/messages forbidden unless preceded by exempting step | ADR-106 `forbidden` |
| `required-before` | Prerequisite tool/pattern must precede a gating claim or mutation | ADR-106 `requiredBefore` |
| `max-steps` | Bounds total trajectory steps and tool-call count | Step economy |
| `no-loops` | Detects consecutive or total identical tool+args retry loops | Loop / runaway prevention |
| `environment-state` | Asserts on `trajectory.environment` (exit code, files, API/DB state) | State vs. Statement (Anthropic) |
| `budget` | Enforces CLEAR caps (`maxTokens`, `maxShadowCostUsd`, `maxLatencyMs`) | ADR-123 / CLEAR framework |
| `fault-free` | Runs live `AgentFaultDiagnosis` (`referenceAwareAqeDetector`) on normalized spans | Bridges `chaos-resilience/diagnosis` |
| `custom` | Deterministic caller-supplied invariant function | Domain-specific contracts |

Every rule supports `severity: 'fatal' | 'warning'` (default `'fatal'`). Any fatal failure fails the trial; warnings are recorded without failing the gate.

### 3. Multi-Trial Stochastic Reliability (`pass@k` & `pass^k`)

`runAgentEvalCase()` runs $k$ isolated trials (default `k = 3`), respects ADR-123 total budget caps, excludes `infra-error` trials from false failures while requiring minimum completed trials, and reports:
- `passAt1`: empirical single-trial pass rate (`passed / completed`).
- `passAtK`: probability of succeeding at least once in $k$ trials (`1 - C(n-c, k)/C(n, k)` when `completed >= k`, or observed `passed > 0 ? 1 : 0`).
- `passPowerK`: empirical consistency (`(passed / completed)^k`) and strict gate (`passed === completed && completed >= requiredTrials` under `passMode: 'pass^k'`).

### 4. Bridges to Existing AQE & Industry Standards

- **RunRecordV1 (`toRunRecordV1`):** Serializes any trial + assertion verdict into `src/validation/eval-run-record.ts`’s `RunRecordV1` format (validated against `validateRunRecord`), enabling offline regrade (`A3`), baseline comparison (`A7`), and paired bootstrap significance (`src/validation/paired-bootstrap.ts`).
- **AgentFaultDiagnosis (`toSanitizedExecutionTrace`):** Converts `AgentTrialTrajectory` steps into `SanitizedExecutionTrace` and runs `referenceAwareAqeDetector` (`src/domains/chaos-resilience/diagnosis/detectors.ts`), turning the synthetic benchmark detector into a live trajectory diagnostic.
- **OpenTelemetry GenAI (`toOtelGenAiSpans` / `fromOtelGenAiSpans`):** Bidirectional mapping to `open-telemetry/semantic-conventions-genai` (`invoke_agent`, `execute_tool`, `chat`, `mcp.tools/call`, `gen_ai.*` attributes) so traces exported from Langfuse, Arize Phoenix, or OTel-instrumented user agents can be asserted offline in CI.
  - **Tool input attributes.** `gen_ai.tool.call.arguments` carries a tool call's input as text: a step's `rawToolInput` when it has one, otherwise `JSON.stringify(toolArgs)`. AQE adds `aqe.tool.raw_input = true` when that text is the step's literal raw input, and omits it when the text was serialized from structured `toolArgs`. On import, a JSON-object value becomes `toolArgs`. The text is also kept as `rawToolInput` when `aqe.tool.raw_input` is `true` or the value is not a JSON object. So text rules (`forbidden-pattern`, `unlessPrecededBy`) still see the original spacing and key order after replay, and structured-only arguments never turn into literal user input.
  - **One reading of tool input.** `no-loops`, `tool-required` argMatchers and the text rules read the same input on the direct path and on replay: `rawToolInput` first, then `toolArgs`, then a carried `gen_ai.tool.call.arguments` attribute (#1745, #1761). Raw text counts as structured arguments only when it is a JSON object without duplicate keys, lossy numbers, or container nesting deeper than 256 levels (`MAX_TOOL_ARGUMENT_DEPTH`). Other text is compared as an opaque literal, and it has no arguments for argMatchers.

### 5. Planned Fleet & QCSD Surface (Phases 1–3)

| Phase | Scope | Status |
| --- | --- | --- |
| **Phase 0** | ADR-135 + internal `src/domains/agent-testing/` core library (`AgentTargetAdapter`, `InProcessAgentAdapter`, `HttpAgentAdapter`, `ReplayTrajectoryAdapter`, 12-rule assertion engine, `pass^k` trial runner, `RunRecordV1` + `AgentFaultDiagnosis` + OTel GenAI bridges) + durable unit & contract tests. No public package exports added yet. | **Implemented in this PR** |
| **Phase 1** | Upon ADR-135 acceptance: expose public `./agent-eval` subpath export and `AgentTesting` namespace, register `agent-testing` in `ALL_DOMAINS`, implement `AgentTestingCoordinator`, wire CLI (`aqe agent-eval`) & MCP parity (`agent_eval_run`, `agent_trajectory_assert`, `agent_fault_diagnose`), implement `CliHostAgentAdapter` & `McpServerAgentAdapter` (delivers `model-change-eval-plan.md` A11/A26). | Planned |
| **Phase 2** | Ship 4 focused `qe-*` agents (`qe-agent-behavior-tester`, `qe-agent-red-teamer`, `qe-mcp-agent-tester`, `qe-trajectory-auditor`), 2 skills, QCSD `HAS_AI_AGENTS` flag, ADR-130 calibrated judge layer, and optional Promptfoo / Inspect AI external adapters + `A18` sandbox. | Planned |
| **Phase 3** | Wave 1 (`A12`: top 10 `qe-*` agents) and Wave 2 (`A16`: remaining `qe-*` agents) dogfood suites, production OTel trace → golden regression importer, optional standalone `@agentic-qe/agent-eval` extraction if CI demand warrants it. | Planned |

---

## Consequences

- **Positive:** Unifies internal `qe-*` agent evaluation and external SDLC user-agent testing on one typed, zero-new-dependency foundation; activates `AgentFaultDiagnosis` on real trajectories; aligns AQE with OpenTelemetry GenAI semantic conventions and `pass^k` reliability rigor.
- **Negative / Cost:** Adds a new domain module to maintain; Phase 1 domain registration will require coordinated updates to existing tests that assert fixed `ALL_DOMAINS` counts.
- **Risk & Mitigation:** Risk of fleet/package bloat is mitigated by strict subpath isolation (`./agent-eval`), keeping all files <500 lines, and delegating heavy sandboxing/red-teaming to optional external adapters.

---

## Verification

Phase 0 acceptance criteria:
- `npm run typecheck` and `npm run lint` pass with zero errors.
- Durable unit & contract tests under `tests/unit/domains/agent-testing/` exercise all 12 assertion rules, ADR-106 compatibility, live `AgentFaultDiagnosis` fault detection, `InProcessAgentAdapter` / `HttpAgentAdapter` (including 429 → `infra-error` and timeout abort) / `ReplayTrajectoryAdapter`, `pass@k`/`pass^k` reliability gating, `RunRecordV1` schema validation via `validateRunRecord()`, and bidirectional OTel GenAI round-trip conversion.
- Existing `npm run test:unit:fast` and `npm run verify:invariants` remain green with zero regressions.

---

## Status History

| Status | Date | Notes |
| --- | --- | --- |
| Proposed (Phase 0 implemented) | 2026-12-23 | Initial ADR draft + Phase 0 generalized `AgentTargetAdapter`, trajectory assertion engine, trial runner, and OTel/RunRecord/FaultDiagnosis bridges |
