# Trust Tier Badges

> Generated from SKILL.md frontmatter `trust_tier` (the same source as trust-tier-manifest.json).
> Do not edit by hand: run `npm run skills:update-badges` in an agentic-qe checkout.
> Policy: ADR-056 - Trust But Verify

## Overview

![Tier 3 (Verified)](https://img.shields.io/badge/Tier%203%20(Verified)-57-brightgreen)
![Tier 2 (Validated)](https://img.shields.io/badge/Tier%202%20(Validated)-5-green)
![Tier 1 (Structured)](https://img.shields.io/badge/Tier%201%20(Structured)-4-yellow)
![Tier 0 (Advisory)](https://img.shields.io/badge/Tier%200%20(Advisory)-33-lightgrey)

**Total Skills**: 99

## Trust Tier Distribution

| Tier | Count | Description |
|------|-------|-------------|
| 3 - Verified | 57 | Full evaluation test suite |
| 2 - Validated | 5 | Has executable validator |
| 1 - Structured | 4 | Has JSON output schema |
| 0 - Advisory | 33 | SKILL.md only |

## Validation Status

| Status | Count |
|--------|-------|
| Passing | 0 |
| Failing | 0 |
| Unknown | 66 |
| Skipped | 33 |

---

## Tier 3 Skills (Fully Verified)

These skills have complete validation infrastructure: JSON schema, validator script, and evaluation test suite.

| Skill | Category | Schema | Validator | Eval Suite | Status |
|-------|----------|--------|-----------|------------|--------|
| a11y-ally | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/a11y-ally.yaml` | Unknown |
| accessibility-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/accessibility-testing.yaml` | Unknown |
| api-testing-patterns | testing-methodologies | `schemas/output.json` | `scripts/validate-config.json` | `evals/api-testing-patterns.yaml` | Unknown |
| brutal-honesty-review | quality-review | `schemas/output.json` | `scripts/validate-config.json` | `evals/brutal-honesty-review.yaml` | Unknown |
| chaos-engineering-resilience | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/chaos-engineering-resilience.yaml` | Unknown |
| cicd-pipeline-qe-orchestrator | infrastructure | `schemas/output.json` | `scripts/validate-config.json` | `evals/cicd-pipeline-qe-orchestrator.yaml` | Unknown |
| compatibility-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | - | Unknown |
| compliance-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/compliance-testing.yaml` | Unknown |
| contract-testing | testing-methodologies | `schemas/output.json` | `scripts/validate-config.json` | `evals/contract-testing.yaml` | Unknown |
| database-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/database-testing.yaml` | Unknown |
| enterprise-integration-testing | enterprise-integration | `schemas/output.json` | `scripts/validate-config.json` | `evals/enterprise-integration-testing.yaml` | Unknown |
| localization-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/localization-testing.yaml` | Unknown |
| middleware-testing-patterns | enterprise-integration | `schemas/output.json` | `scripts/validate-config.json` | `evals/middleware-testing-patterns.yaml` | Unknown |
| mobile-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/mobile-testing.yaml` | Unknown |
| mutation-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/mutation-testing.yaml` | Unknown |
| n8n-expression-testing | n8n-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/n8n-expression-testing.yaml` | Unknown |
| n8n-integration-testing-patterns | n8n-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/n8n-integration-testing-patterns.yaml` | Unknown |
| n8n-security-testing | n8n-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/n8n-security-testing.yaml` | Unknown |
| n8n-trigger-testing-strategies | n8n-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/n8n-trigger-testing-strategies.yaml` | Unknown |
| n8n-workflow-testing-fundamentals | n8n-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/n8n-workflow-testing-fundamentals.yaml` | Unknown |
| observability-testing-patterns | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/observability-testing-patterns.yaml` | Unknown |
| pentest-validation | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/pentest-validation.yaml` | Unknown |
| performance-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/performance-testing.yaml` | Unknown |
| qcsd-cicd-swarm | qcsd-phases | `schemas/output.json` | `scripts/validate-config.json` | `evals/qcsd-cicd-swarm.yaml` | Unknown |
| qcsd-development-swarm | qcsd-phases | `schemas/output.json` | `scripts/validate-config.json` | `evals/qcsd-development-swarm.yaml` | Unknown |
| qcsd-ideation-swarm | qcsd-phases | `schemas/output.json` | `scripts/validate-config.json` | `evals/qcsd-ideation-swarm.yaml` | Unknown |
| qcsd-production-swarm | qcsd-phases | `schemas/output.json` | `scripts/validate-config.json` | `evals/qcsd-production-swarm.yaml` | Unknown |
| qcsd-refinement-swarm | qcsd-phases | `schemas/output.json` | `scripts/validate-config.json` | `evals/qcsd-refinement-swarm.yaml` | Unknown |
| qe-browser | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-browser.yaml` | Unknown |
| qe-chaos-resilience | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-chaos-resilience.yaml` | Unknown |
| qe-code-intelligence | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-code-intelligence.yaml` | Unknown |
| qe-court | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-court.yaml` | Unknown |
| qe-coverage-analysis | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-coverage-analysis.yaml` | Unknown |
| qe-defect-intelligence | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-defect-intelligence.yaml` | Unknown |
| qe-learning-optimization | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-learning-optimization.yaml` | Unknown |
| qe-quality-assessment | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-quality-assessment.yaml` | Unknown |
| qe-requirements-validation | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-requirements-validation.yaml` | Unknown |
| qe-test-execution | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-test-execution.yaml` | Unknown |
| qe-test-generation | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-test-generation.yaml` | Unknown |
| qe-visual-accessibility | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/qe-visual-accessibility.yaml` | Unknown |
| quality-metrics | testing-methodologies | `schemas/output.json` | `scripts/validate-config.json` | `evals/quality-metrics.yaml` | Unknown |
| regression-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/regression-testing.yaml` | Unknown |
| risk-based-testing | testing-methodologies | `schemas/output.json` | `scripts/validate-config.json` | `evals/risk-based-testing.yaml` | Unknown |
| security-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/security-testing.yaml` | Unknown |
| security-visual-testing | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/security-visual-testing.yaml` | Unknown |
| sherlock-review | quality-review | `schemas/output.json` | `scripts/validate-config.json` | `evals/sherlock-review.yaml` | Unknown |
| shift-left-testing | testing-methodologies | `schemas/output.json` | `scripts/validate-config.json` | `evals/shift-left-testing.yaml` | Unknown |
| shift-right-testing | testing-methodologies | `schemas/output.json` | `scripts/validate-config.json` | `evals/shift-right-testing.yaml` | Unknown |
| test-automation-strategy | testing-methodologies | `schemas/output.json` | `scripts/validate-config.json` | `evals/test-automation-strategy.yaml` | Unknown |
| test-data-management | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/test-data-management.yaml` | Unknown |
| test-design-techniques | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/test-design-techniques.yaml` | Unknown |
| test-reporting-analytics | analytics | `schemas/output.json` | `scripts/validate-config.json` | `evals/test-reporting-analytics.yaml` | Unknown |
| testability-scoring | testing-methodologies | `schemas/output.json` | `scripts/validate-config.json` | `evals/testability-scoring.yaml` | Unknown |
| validation-pipeline | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/validation-pipeline.yaml` | Unknown |
| verification-quality | - | `schemas/output.json` | `scripts/validate-config.json` | `evals/verification-quality.yaml` | Unknown |
| visual-testing-advanced | specialized-testing | `schemas/output.json` | `scripts/validate-config.json` | `evals/visual-testing-advanced.yaml` | Unknown |
| wms-testing-patterns | enterprise-integration | `schemas/output.json` | `scripts/validate-config.json` | `evals/wms-testing-patterns.yaml` | Unknown |

---

## Tier 2 Skills (Validated)

These skills have a validator script but no evaluation test suite yet.

| Skill | Category | Schema | Validator | Status |
|-------|----------|--------|-----------|--------|
| bug-reporting-excellence | quality-communication | `schemas/output.json` | `scripts/validate-config.json` | Unknown |
| code-review-quality | development-practices | `schemas/output.json` | `scripts/validate-config.json` | Unknown |
| qe-iterative-loop | - | `schemas/output.json` | `scripts/validate-config.json` | Unknown |
| refactoring-patterns | development-practices | `schemas/output.json` | `scripts/validate-config.json` | Unknown |
| tdd-london-chicago | development-practices | `schemas/output.json` | `scripts/validate-config.json` | Unknown |

---

## Tier 1 Skills (Structured)

These skills have a JSON output schema but no validator yet.

| Skill | Category | Schema |
|-------|----------|--------|
| agentic-quality-engineering | qe-core | `schemas/output.json` |
| consultancy-practices | professional-practice | `schemas/output.json` |
| technical-writing | communication | `schemas/output.json` |
| test-environment-management | specialized-testing | `schemas/output.json` |

---

## Upgrading Skills

To upgrade a skill to a higher trust tier:

### Tier 0 -> Tier 1 (Add Schema)
1. Create `{skill}/schemas/output.json` with JSON Schema
2. Add `trust_tier: 1` to frontmatter
3. Run `npm run skills:tier-manifest && npm run skills:update-badges` (in an agentic-qe checkout)

### Tier 1 -> Tier 2 (Add Validator)
1. Create `{skill}/scripts/validate-config.json` (validator config)
2. Add `trust_tier: 2` and validation paths to frontmatter
3. Run `npm run skills:tier-manifest && npm run skills:update-badges` (in an agentic-qe checkout)

### Tier 2 -> Tier 3 (Add Evals)
1. Create `{skill}/evals/{skill}.yaml` with test cases
2. Add `trust_tier: 3` and eval_path to frontmatter
3. Run `npm run skills:tier-manifest && npm run skills:update-badges` (in an agentic-qe checkout)

---

## CI Integration

Add this to your GitHub Actions workflow:

```yaml
- name: Validate Skill Manifest
  run: npm run skills:tier-manifest:check && npx tsx scripts/update-skill-manifest.ts --check

- name: Check Tier 3 Skills Pass
  run: |
    for skill in api-testing-patterns security-testing performance-testing; do
      node node_modules/agentic-qe/scripts/validate-skill.cjs "$skill" --self-test
    done
```

---

*Generated by update-skill-manifest.ts per ADR-056*
