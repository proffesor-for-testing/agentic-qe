# Multi-Platform Setup Guide

> Agentic QE supports 12 coding agent platforms via MCP (Model Context Protocol).
> This guide covers setup for all platforms.

## Quick Setup

The fastest way to configure any platform:

```bash
# Auto-setup with init flag
npx agentic-qe init --auto --with-copilot
npx agentic-qe init --auto --with-cursor
npx agentic-qe init --auto --with-all-platforms

# Or use the platform command directly
npx agentic-qe platform setup copilot
npx agentic-qe platform setup cursor

# List all platforms and their status
npx agentic-qe platform list

# Verify a platform's configuration
npx agentic-qe platform verify copilot
```

## Platform Reference

| Platform | Config Path | Format | Rules File | Auto-Detect |
|----------|-------------|--------|------------|-------------|
| Claude Code | `.claude/mcp.json` | JSON | `CLAUDE.md` | Built-in |
| OpenCode | `opencode.json` | JSON | — | `opencode.json` |
| Kiro | `.kiro/settings/mcp.json` | JSON | `.kiro/steering/` | `.kiro/` |
| GitHub Copilot | `.vscode/mcp.json` | JSON | `.github/copilot-instructions.md` | `.vscode/` |
| Cursor | `.cursor/mcp.json` | JSON | `.cursorrules` | `.cursor/` |
| Cline | `.vscode/cline_mcp_settings.json` | JSON | `.vscode/cline_custom_modes.json` | — |
| Kilo Code | `.kilocode/mcp.json` | JSON | `.kilocode/modes.json` | `.kilocode/` |
| Roo Code | `.roo/mcp.json` | JSON | `.roo/modes.json` | `.roo/` |
| OpenAI Codex CLI | `.codex/config.toml` | TOML | `AGENTS.md` | `.codex/` |
| Windsurf | `.windsurf/mcp_config.json` | JSON | `.windsurfrules` | `.windsurf/` |
| Continue.dev | `.continue/config.yaml` | YAML | `.continue/rules/aqe-qe-standards.yaml` | `.continue/` |
| Google Antigravity | `.agents/plugins/agentic-qe/mcp_config.json` | JSON | `.agents/plugins/agentic-qe/rules/AGENTS.md` | `.antigravity-plugin/`, `.agents/plugins/agentic-qe/`, `.agents/hooks.json`, `.agents/rules/` |

---

## GitHub Copilot

### Automated Setup

```bash
npx agentic-qe init --auto --with-copilot
# or
npx agentic-qe platform setup copilot
```

### Manual Setup

Create `.vscode/mcp.json`, setting `AQE_INIT_VERSION` to your installed version (`aqe --version`):

> `AQE_INIT_VERSION` is a version stamp the server ignores (#1269): VS Code caches MCP tool schemas until the launch config changes, so changing the stamp after an upgrade makes it reload the tools. `aqe init` writes and updates it for you. If Copilot still reports stale tool errors, run **MCP: Reset Cached Tools** from the Command Palette and restart the server.

```json
{
  "servers": {
    "agentic-qe": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "--allow-scripts=better-sqlite3,hnswlib-node", "agentic-qe@latest", "mcp"],
      "env": {
        "AQE_MEMORY_PATH": ".agentic-qe/memory.db",
        "AQE_V3_MODE": "true",
        "AQE_INIT_VERSION": "3.15.16"
      }
    }
  }
}
```

The installer also creates `.github/copilot-instructions.md` with QE behavioral rules.

> **Note**: Copilot uses `servers` as the config key, not `mcpServers`.

---

## Cursor

### Automated Setup

```bash
npx agentic-qe init --auto --with-cursor
# or
npx agentic-qe platform setup cursor
```

### Manual Setup

Create `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agentic-qe": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "--allow-scripts=better-sqlite3,hnswlib-node", "agentic-qe@latest", "mcp"],
      "env": {
        "AQE_MEMORY_PATH": ".agentic-qe/memory.db",
        "AQE_V3_MODE": "true"
      }
    }
  }
}
```

The installer also creates `.cursorrules` with QE behavioral rules.

---

## Cline

### Automated Setup

```bash
npx agentic-qe init --auto --with-cline
# or
npx agentic-qe platform setup cline
```

### Manual Setup

Create `.vscode/cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "agentic-qe": {
      "command": "npx",
      "args": ["-y", "--allow-scripts=better-sqlite3,hnswlib-node", "agentic-qe@latest", "mcp"],
      "env": {
        "AQE_MEMORY_PATH": ".agentic-qe/memory.db",
        "AQE_V3_MODE": "true"
      },
      "alwaysAllow": [
        "fleet_init", "fleet_status", "fleet_health",
        "agent_list", "agent_metrics", "agent_status",
        "team_list", "team_health",
        "task_list", "task_status",
        "test_generate_enhanced",
        "coverage_analyze_sublinear", "quality_assess",
        "defect_predict", "code_index", "code_impact",
        "memory_store", "memory_retrieve", "memory_query", "memory_usage",
        "model_route", "routing_metrics", "aqe_health"
      ]
    }
  }
}
```

The installer also creates a custom QE Engineer mode in `.vscode/cline_custom_modes.json`.

> **Cline-specific**: Supports `alwaysAllow` for auto-approving safe read-only tools.

---

## Kilo Code

### Automated Setup

```bash
npx agentic-qe init --auto --with-kilocode
# or
npx agentic-qe platform setup kilocode
```

### Manual Setup

Create `.kilocode/mcp.json`:

```json
{
  "mcpServers": {
    "agentic-qe": {
      "command": "npx",
      "args": ["-y", "--allow-scripts=better-sqlite3,hnswlib-node", "agentic-qe@latest", "mcp"],
      "env": {
        "AQE_MEMORY_PATH": ".agentic-qe/memory.db",
        "AQE_V3_MODE": "true"
      },
      "alwaysAllow": [
        "fleet_init", "fleet_status", "fleet_health",
        "agent_list", "agent_metrics", "agent_status",
        "team_list", "team_health", "task_list", "task_status",
        "test_generate_enhanced", "coverage_analyze_sublinear",
        "quality_assess", "defect_predict", "code_index", "code_impact",
        "memory_store", "memory_retrieve", "memory_query", "memory_usage",
        "model_route", "routing_metrics", "aqe_health"
      ]
    }
  }
}
```

The installer also creates a custom QE mode in `.kilocode/modes.json`.

---

## Roo Code

### Automated Setup

```bash
npx agentic-qe init --auto --with-roocode
# or
npx agentic-qe platform setup roocode
```

### Manual Setup

Create `.roo/mcp.json`:

```json
{
  "mcpServers": {
    "agentic-qe": {
      "command": "npx",
      "args": ["-y", "--allow-scripts=better-sqlite3,hnswlib-node", "agentic-qe@latest", "mcp"],
      "env": {
        "AQE_MEMORY_PATH": ".agentic-qe/memory.db",
        "AQE_V3_MODE": "true"
      },
      "alwaysAllow": [
        "fleet_init", "fleet_status", "fleet_health",
        "agent_list", "agent_metrics", "agent_status",
        "team_list", "team_health", "task_list", "task_status",
        "test_generate_enhanced", "coverage_analyze_sublinear",
        "quality_assess", "defect_predict", "code_index", "code_impact",
        "memory_store", "memory_retrieve", "memory_query", "memory_usage",
        "model_route", "routing_metrics", "aqe_health"
      ]
    }
  }
}
```

The installer also creates a custom QE mode in `.roo/modes.json`.

---

## OpenAI Codex CLI

### Automated Setup

```bash
npx agentic-qe init --auto --with-codex
# or
npx agentic-qe platform setup codex
```

Codex guidance is independent from MCP, hooks, and skills. Choose the eager
`AGENTS.md` payload with `--codex-guidance full|compact|none` on either command.
`full` is the default. `compact` keeps only the safety and verification
contract and is capped at 512 UTF-8 bytes including AQE's ownership sentinels
(a conservative ceiling of 171 planning tokens at three bytes per token).
`none` removes only well-formed AQE-owned sentinel blocks. It leaves all other
`AGENTS.md` bytes untouched and still provisions MCP, hooks, and skills.
On an existing `AGENTS.md`, `full` and `compact` add or replace only the
AQE-owned block. Switching to `none` removes that block and restores the
pre-existing bytes, including the file's original trailing newline state.

```bash
npx agentic-qe init --auto --with-codex --codex-guidance compact
npx agentic-qe platform setup codex --codex-guidance none
npx agentic-qe platform verify codex --codex-guidance none
```

Ruflo integration is deliberately opt-in. Add it only when you want its
development-time coordination guidance and lifecycle hooks:

```bash
npx agentic-qe init --auto --with-codex --with-ruflo
# or
npx agentic-qe platform setup codex --with-ruflo
```

Without `--with-ruflo`, setup prints that Ruflo was not installed and shows the
opt-in flag. AQE hooks and the five default Codex QE skills are still installed.

### Manual Setup

Create `.codex/config.toml`:

```toml
[mcp_servers.agentic-qe]
type = "stdio"
command = "npx"
args = ["-y", "--allow-scripts=better-sqlite3,hnswlib-node", "agentic-qe@latest", "mcp"]

[mcp_servers.agentic-qe.env]
AQE_MEMORY_PATH = ".agentic-qe/memory.db"
AQE_V3_MODE = "true"
```

The installer provisions the complete repository-scoped Codex QE surface:

- `.codex/config.toml` with the Agentic QE MCP server;
- `AGENTS.md` with QE behavioral rules;
- `.codex/hooks.json` and local AQE hook adapters/runtimes for routing,
  guardrails, and outcome learning;
- curated Codex-native QE skills under `.agents/skills/`.

When `--with-ruflo` is selected, setup additionally installs the Ruflo adapter,
runtime bridge, lifecycle groups, and `aqe-ruflo` guidance skill. It does not
add Ruflo as an Agentic QE runtime dependency.

Verify every installed component after setup:

```bash
npx agentic-qe platform verify codex
```

For deliberate variants, verify the same intent explicitly:

```bash
npx agentic-qe platform verify codex --no-mcp
npx agentic-qe platform verify codex --with-ruflo
```

The command reports MCP config, instructions, hooks, adapters, runtimes, and
discoverable QE skills separately, and exits unsuccessfully when a component is
missing or invalid.

> **Codex-specific**: Uses TOML config format and `AGENTS.md` for behavioral instructions.

---

## Windsurf

### Automated Setup

```bash
npx agentic-qe init --auto --with-windsurf
# or
npx agentic-qe platform setup windsurf
```

### Manual Setup

Create `.windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "agentic-qe": {
      "command": "npx",
      "args": ["-y", "--allow-scripts=better-sqlite3,hnswlib-node", "agentic-qe@latest", "mcp"],
      "env": {
        "AQE_MEMORY_PATH": ".agentic-qe/memory.db",
        "AQE_V3_MODE": "true"
      }
    }
  }
}
```

The installer also creates `.windsurfrules` with QE behavioral rules.

---

## Continue.dev

### Automated Setup

```bash
npx agentic-qe init --auto --with-continuedev
# or
npx agentic-qe platform setup continuedev
```

### Manual Setup

Create `.continue/config.yaml`:

```yaml
mcpServers:
  - name: agentic-qe
    command: npx
    args:
      - "-y"
      - "--allow-scripts=better-sqlite3,hnswlib-node"
      - "agentic-qe@latest"
      - "mcp"
    env:
      AQE_MEMORY_PATH: ".agentic-qe/memory.db"
      AQE_V3_MODE: "true"
```

The installer also creates `.continue/rules/aqe-qe-standards.yaml` with QE rules in YAML format.

> **Continue.dev-specific**: Uses YAML config format with array-style MCP server entries.

---

## Google Antigravity

Google Antigravity (CLI `agy`, Antigravity 2.0 desktop app, and Antigravity IDE) loads project-scoped MCP servers, behavioral rules, lifecycle hooks, and skills from workspace plugins under `.agents/plugins/<name>/`.

### Automated Setup

```bash
npx agentic-qe init --auto --with-antigravity
# or
npx agentic-qe platform setup antigravity
```

This creates a self-contained, auto-discovered Antigravity workspace plugin under `.agents/plugins/agentic-qe/`:

- `.agents/plugins/agentic-qe/plugin.json` — native Antigravity plugin manifest (togglable via `agy plugin enable/disable agentic-qe`)
- `.agents/plugins/agentic-qe/mcp_config.json` — stdio MCP server configuration with `cwd: "${PLUGIN_ROOT}/../../.."` so `process.cwd()` and `.agentic-qe/memory.db` resolve to the workspace root (supports `--no-database` and `--no-mcp`)
- `.agents/plugins/agentic-qe/rules/AGENTS.md` — consolidated QE behavioral rules (no collision with Codex root `AGENTS.md`)
- `.agents/plugins/agentic-qe/hooks.json` + `hooks/` — native Antigravity camelCase lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) with per-event deduplication
- `.agents/plugins/agentic-qe/agents/` — 11 specialized QE agents (`qe-test-architect`, `qe-fleet-commander`, `qe-security-scanner`, `qe-chaos-engineer`, `qe-regression-analyzer`, `qe-requirements-validator` on `pro`; `qe-coverage-specialist`, `qe-flaky-hunter`, `qe-performance-tester`, `qe-quality-gate`, `qe-tdd-specialist` on `flash`)
- `.agents/plugins/agentic-qe/skills/` — 14 QE skills: 5 workflow skills (`aqe-plan-quality`, `aqe-plan-work`, `aqe-research`, `aqe-review-quality`, `aqe-test-change`) + 9 core QE skills (`qe-test-generation`, `qe-coverage-analysis`, `qe-test-execution`, `qe-chaos-resilience`, `qe-quality-assessment`, `chaos-engineering-resilience`, `mutation-testing`, `risk-based-testing`, `tdd-london-chicago`)

### Standalone Fleet Plugin

To install the full 11-agent, 9-skill AQE fleet bundle globally in Antigravity (its bundled MCP server stores state in Antigravity's `${PLUGIN_DATA}` directory rather than the read-only `PLUGIN_ROOT`):

```bash
agy plugin install ./plugins/agentic-qe-antigravity
agy plugin validate ./plugins/agentic-qe-antigravity --strict
```

> **Coexistence**: If you install the global `aqe` plugin **and** also provision a workspace plugin (`.agents/plugins/agentic-qe/`), disable the global plugin's duplicate MCP server (`agy mcp disable aqe_agentic-qe`) so the workspace-scoped `agentic-qe_agentic-qe` server owns the repo's `.agentic-qe/memory.db` while you keep all 11 QE agents and 9 skills. The hook adapter automatically deduplicates identical events across both plugins.

### Global MCP Registration (Optional)

To register the AQE MCP server globally across all Antigravity workspaces (`~/.gemini/config/mcp_config.json`):

```bash
agy mcp add --env AQE_V3_MODE=true --env AQE_MEMORY_PATH=.agentic-qe/memory.db agentic-qe -- npx -y --allow-scripts=better-sqlite3,hnswlib-node agentic-qe@latest mcp
```

### Verification

```bash
npx agentic-qe platform verify antigravity
# Optional: validate directly with Antigravity CLI
agy plugin validate .agents/plugins/agentic-qe --strict
```

---

## Multi-Platform Setup

To configure all platforms at once:

```bash
npx agentic-qe init --auto --with-all-platforms
```

This creates config files for all 9 registered platforms. Files are merge-safe — existing configs are preserved and AQE entries are appended.

## Auto-Detection

When running `npx agentic-qe init --auto`, platforms are auto-detected based on directory presence:

| Directory Exists | Platform Auto-Configured |
|-----------------|--------------------------|
| `.vscode/` | GitHub Copilot |
| `.cursor/` | Cursor |
| `.kilocode/` | Kilo Code |
| `.roo/` | Roo Code |
| `.codex/` | OpenAI Codex CLI |
| `.windsurf/` | Windsurf |
| `.continue/` | Continue.dev |
| `.antigravity-plugin/`, `.agents/plugins/agentic-qe/`, `.agents/hooks.json`, `.agents/rules/` | Google Antigravity |

> **Note**: Cline is not auto-detected (shares `.vscode/` with Copilot). Use `--with-cline` explicitly.
>
> **Note**: Google Antigravity is only auto-detected from Antigravity-specific markers. Plain Gemini CLI repos (`GEMINI.md`, `.gemini/`), generic `.agent/` / `_agents/` folders, and Codex skill or plugin-marketplace trees under `.agents/` do not trigger it. Use `--with-antigravity` to install explicitly.

## Verifying Configuration

```bash
# Check all platforms
npx agentic-qe platform list

# Verify a specific platform
npx agentic-qe platform verify cursor
```

Verify checks:
1. Config file exists at expected path
2. Config file is valid JSON/TOML/YAML
3. Config contains `agentic-qe` server entry
4. Rules/behavioral file exists

## Troubleshooting

**Config not detected**: Run `npx agentic-qe platform verify <name>` to see which checks fail.

**Merge conflicts**: The installer merges safely into existing configs. If you see issues, delete the AQE entry from the config and re-run setup.

**MCP server not starting**: Ensure `npx agentic-qe mcp` works standalone first:
```bash
npx -y --allow-scripts=better-sqlite3,hnswlib-node agentic-qe@latest mcp
```

With npm 12, the `--allow-scripts` flag is required: without it npm skips the install scripts that build `better-sqlite3`, and `fleet_init` fails. If an earlier launch already left a broken npx cache, the error names the cache directory and the commands that repair it; restart the MCP server afterwards.
