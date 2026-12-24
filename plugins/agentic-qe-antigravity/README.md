# agentic-qe-antigravity

Native Google Antigravity plugin for the Agentic QE (AQE) v3 platform. Bundles 11 specialized QE agents (routed across `pro` and `flash` tiers), 9 core QE skills, QE behavioral rules, native Antigravity lifecycle hooks, and the `agentic-qe` MCP server pinned to the plugin version.

Works across **Antigravity CLI (`agy`)**, **Antigravity 2.0**, and **Antigravity IDE**.

## Install

### Option 1: Install as a standalone Antigravity plugin

```bash
agy plugin install ./plugins/agentic-qe-antigravity
```

Or validate the bundle directly:

```bash
agy plugin validate ./plugins/agentic-qe-antigravity --strict
```

### Option 2: Workspace provisioning via `aqe init` (recommended for projects)

```bash
npx agentic-qe init --auto --with-antigravity
# or
npx agentic-qe platform setup antigravity
npx agentic-qe platform verify antigravity
```

This creates a self-contained, auto-discovered Antigravity workspace plugin under `.agents/plugins/agentic-qe/` containing the workspace-rooted MCP server, behavioral rules, lifecycle hooks, all 11 specialized QE agents, and 14 QE skills (5 workflow + 9 core QE skills).

## What's Included

- **MCP Server (`mcp_config.json`)**: Starts `npx -y --allow-scripts=better-sqlite3,hnswlib-node agentic-qe@<version> mcp` with `cwd` and `AQE_MEMORY_PATH` rooted in Antigravity's persistent `${PLUGIN_DATA}` directory (never writing into the read-only `PLUGIN_ROOT`, while leaving `AQE_PROJECT_ROOT` unset for caller overrides).
- **11 Specialized QE Agents (`agents/`)**: `qe-test-architect`, `qe-fleet-commander`, `qe-security-scanner`, `qe-chaos-engineer`, `qe-regression-analyzer`, `qe-requirements-validator` (`pro`), and `qe-coverage-specialist`, `qe-flaky-hunter`, `qe-performance-tester`, `qe-quality-gate`, `qe-tdd-specialist` (`flash`).
- **9 Core QE Skills (`skills/`)**: `qe-test-generation`, `qe-coverage-analysis`, `qe-test-execution`, `qe-chaos-resilience`, `qe-quality-assessment`, `chaos-engineering-resilience`, `mutation-testing`, `risk-based-testing`, `tdd-london-chicago`.
- **Behavioral Rules (`rules/AGENTS.md`)**: Always-on QE workflow guidance.
- **Lifecycle Hooks (`hooks.json`)**: Native camelCase Antigravity hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) wired to the AQE hook runtime (with per-event deduplication when coexisting with a workspace plugin).

## Coexisting with a Workspace Plugin

Option 1 (global `aqe` fleet plugin) and Option 2 (workspace `.agents/plugins/agentic-qe` plugin) are alternatives:

- Use **Option 2** when you want the MCP server rooted at the project workspace (`cwd: "${PLUGIN_ROOT}/../../.."`) using the repo's `.agentic-qe/memory.db`.
- Use **Option 1** when you want the 11 QE agents and 9 core skills available globally across all workspaces (its bundled MCP server stores state in `${PLUGIN_DATA}/.agentic-qe/memory.db`).
- To use **both** in a repo (the global plugin's 11 QE agents + 9 skills alongside the workspace plugin's repo-scoped MCP server), disable the global plugin's duplicate MCP server:

```bash
agy mcp disable aqe_agentic-qe
```

## Versioning

`scripts/sync-plugin-versions.cjs` keeps `plugin.json` and the `agentic-qe@<version>` pin in `mcp_config.json` synchronized with the root `package.json` version.
