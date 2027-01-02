# SPEC-041-B: Workflow Automation

| Field | Value |
|-------|-------|
| **Specification ID** | SPEC-041-B |
| **Parent ADR** | [ADR-041](../adrs/ADR-041-v3-qe-cli-enhancement.md) |
| **Version** | 1.1 |
| **Status** | Implemented |
| **Last Updated** | 2027-01-02 |
| **Author** | Claude Code |

---

## Overview

This specification defines the workflow automation system including YAML pipeline definitions, scheduled execution, and event triggers.

---

## Workflow Definition Schema

```yaml
# qe-pipeline.yaml
name: daily-qe-pipeline
schedule: "0 2 * * *"  # 2 AM daily

stages:
  - name: test-generation
    command: aqe test generate
    params:
      target: src/
      coverage-goal: 90
      ai-enhanced: true

  - name: parallel-execution
    command: aqe test execute
    params:
      parallel: 8
      retry: 3
      timeout: 300

  - name: coverage-analysis
    command: aqe coverage analyze
    params:
      gap-detection: true
      report-format: html

  - name: quality-gate
    command: aqe quality gate
    params:
      fail-threshold: 80
      coverage-min: 85

triggers:
  - event: push
    branches: [main, develop]
  - event: pull_request
    types: [opened, synchronize]
```

---

## Stage Params and Conditions

`params` is a mapping of literal values for one stage. The stage's action receives its own `params` as input. The values are not shared with other stages. A list (`params: [a, b]`) or a single value is rejected.

A stage `condition` (and, in the MCP step format, `skipCondition`) reads `input.<key>` as **that stage's own `params` layered over the workflow-level input**:

1. If the stage's own `params` has the key, the condition uses that value.
2. Otherwise it uses the workflow-level input: `--params` for `aqe workflow run`, or `input` for MCP `pipeline_run` and `aqe pipeline run`.
3. It never uses a key that only another stage's `params` sets.

```yaml
stages:
  - name: prod-smoke
    command: aqe visual test
    params: { env: prod, url: "https://example.com/" }
    condition: { path: input.env, operator: eq, value: prod }   # sees prod
  - name: dev-smoke
    command: aqe visual test
    params: { env: dev, url: "https://dev.example.com/" }
    condition: { path: input.env, operator: eq, value: dev }    # sees dev
  - name: report
    command: aqe quality assess
    condition: { path: input.env, operator: eq, value: ci }     # sees --params only
```

With `aqe workflow run pipeline.yaml --params '{"env":"ci"}'` all three stages run. Until [#1771](https://github.com/proffesor-for-testing/agentic-qe/issues/1771), `aqe workflow run` merged every stage's `params` into the workflow input, so a condition saw the value of the last stage that set the key, and stage params replaced `--params` keys of the same name. An action's `context.input` is now the workflow-level input only.

The MCP step format (`pipeline_load`, `pipeline_validate`, `aqe pipeline load`) accepts the same per-step `params` mapping, with the same rules:

```yaml
id: visual-smoke
name: Visual smoke
steps:
  - id: home
    name: Home page
    domain: visual-accessibility
    action: runVisualTest
    params:
      url: "https://example.com/"
      viewport: { width: 800, height: 600 }
```

### YAML Rules

All pipeline readers use the same bounded YAML reader: the CLI (`aqe workflow`, `aqe pipeline`) and MCP (`pipeline_load`, `pipeline_validate`). It rejects:

- files over 10,000 lines, lines over 10,000 characters, and nesting deeper than 20 levels, including nesting added by alias expansion
- the keys `__proto__`, `constructor` and `prototype`, and unknown or cyclic aliases
- unquoted `{{VAR}}` templates
- the collection tags `!!binary`, `!!set` and `!!omap`; use a plain string, list or mapping instead

Two common mistakes fail with a hint that says to quote the value:

| Mistake | Fix |
|---------|-----|
| `name: Run: now`: a `: ` inside a plain value | `name: "Run: now"` |
| `schedule: */15 * * * *`: a leading `*` is read as an alias | `schedule: "*/15 * * * *"` |

---

## CLI Commands

```bash
# Run workflow
aqe workflow run qe-pipeline.yaml

# Schedule workflow
aqe workflow schedule qe-pipeline.yaml

# List scheduled workflows
aqe workflow list --scheduled

# Cancel scheduled workflow
aqe workflow cancel <workflow-id>
```

---

## Configuration

```typescript
const QE_CLI_CONFIG = {
  streaming: {
    enabled: true,
    bufferSize: 100,
    updateIntervalMs: 50
  }
};
```

---

## Security Constraints

| Constraint | Value | Reason |
|------------|-------|--------|
| YAML max lines | 10,000 | Prevent DoS |
| JSON max size | 10 MB | Memory protection |
| Allowed scheduler paths | home, cwd, tmp | Path traversal prevention |

---

## Implementation Files

| File | LOC | Description |
|------|-----|-------------|
| `workflow-parser.ts` | ~300 | YAML workflow parser |
| `shared/utils/yaml-content.ts` | ~120 | Bounded YAML reader shared by CLI and MCP |
| `persistent-scheduler.ts` | ~400 | Cron-based scheduler |

---

## Test Coverage

- 26 tests for workflow automation
- Schedule parsing verified
- Trigger conditions tested

---

## Validation Rules

| Rule ID | Description | Severity |
|---------|-------------|----------|
| SPEC-041-B-001 | Workflow YAML must be valid | Error |
| SPEC-041-B-002 | Schedule must be valid cron expression | Error |
| SPEC-041-B-003 | Stage commands must be whitelisted | Error |

---

## Changelog

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 1.0 | 2026-01-14 | Claude Code | Initial specification |
| 1.1 | 2027-01-02 | Claude Code | Stage params, condition scope (#1771), MCP step params and YAML rules (#1772) |

---

## References

- [Parent ADR](../adrs/ADR-041-v3-qe-cli-enhancement.md)
- [SPEC-041-A: Interactive Wizards](./SPEC-041-A-interactive-wizards.md)
