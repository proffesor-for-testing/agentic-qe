# Configuration Reference

Complete reference for Agentic QE v3 configuration.

## Configuration File

Create `.agentic-qe/config.yaml` in your project root:

```yaml
v3:
  version: "3.0.0"

  # ============================================
  # DOMAIN CONFIGURATION
  # ============================================
  domains:
    - test-generation
    - test-execution
    - coverage-analysis
    - quality-assessment
    - defect-intelligence
    - code-intelligence
    - requirements-validation
    - security-compliance
    - contract-testing
    - visual-accessibility
    - chaos-resilience
    - learning-optimization

  # ============================================
  # AGENT CONFIGURATION
  # ============================================
  agents:
    maxConcurrent: 15          # Max concurrent agents
    timeout: 300000            # Agent timeout (ms)
    retryOnFailure: true       # Retry failed agents
    maxRetries: 3              # Max retry attempts

  # ============================================
  # MEMORY CONFIGURATION
  # ============================================
  memory:
    backend: hybrid            # sqlite | agentdb | hybrid

    sqlite:
      path: .agentic-qe/memory.db

    agentdb:
      enabled: true

    hnsw:
      enabled: true
      M: 16                    # Connections per layer
      efConstruction: 200      # Construction quality
      efSearch: 100            # Search quality

  # ============================================
  # LEARNING CONFIGURATION
  # ============================================
  learning:
    enabled: true
    neuralLearning: true
    patternRetention: 180      # Days to retain patterns
    transferEnabled: true
    consolidationSchedule: "0 18 * * 5"  # Friday 6pm

  # ============================================
  # COVERAGE CONFIGURATION
  # ============================================
  coverage:
    algorithm: sublinear       # sublinear | traditional
    thresholds:
      statements: 80
      branches: 75
      functions: 85
      lines: 80
    newCodeThreshold: 85
    riskWeighted: true

  # ============================================
  # QUALITY GATES
  # ============================================
  qualityGates:
    coverage:
      min: 80
      blocking: true
    complexity:
      max: 15
      blocking: false
    vulnerabilities:
      critical: 0
      high: 0
      blocking: true
    duplications:
      max: 3
      blocking: false

  # ============================================
  # SECURITY CONFIGURATION
  # ============================================
  security:
    scanOnCommit: true
    scanDependencies: true
    blockOnCritical: true
    compliance:
      - soc2
      - gdpr

  # ============================================
  # CODE INTELLIGENCE
  # ============================================
  codeIntelligence:
    indexOnChange: true
    incrementalIndex: true
    semanticSearch: true
    embeddingModel: code-embedding
    embeddingDimensions: 384

  # ============================================
  # TEST EXECUTION
  # ============================================
  execution:
    parallel: true
    workers: auto              # auto = CPU cores - 1
    timeout: 30000
    retryFlaky: true
    maxRetries: 3
    retryDelay: 1000

  # ============================================
  # HOOKS
  # ============================================
  hooks:
    enabled: true
    preTask: true
    postTask: true
    postEdit: true
    sessionRestore: true

  # ============================================
  # BACKGROUND WORKERS
  # ============================================
  workers:
    count: 12
    idleTimeout: 60000

  # ============================================
  # REPORTING
  # ============================================
  reporting:
    formats:
      - json
      - html
      - junit
    outputDir: reports/
    includeTimings: true
    includeLogs: true
```

## Environment Variables

Override config with environment variables:

```bash
# Core settings
AQE_V3_MAX_AGENTS=15
AQE_V3_MEMORY_BACKEND=hybrid

# HNSW settings
AQE_V3_HNSW_ENABLED=true
AQE_V3_HNSW_M=16
AQE_V3_HNSW_EF_CONSTRUCTION=200
AQE_V3_HNSW_EF_SEARCH=100

# Learning
AQE_V3_NEURAL_LEARNING=true
AQE_V3_PATTERN_RETENTION=180

# Coverage
AQE_V3_COVERAGE_ALGORITHM=sublinear
AQE_V3_COVERAGE_THRESHOLD=80

# Security
AQE_V3_SECURITY_SCAN_ON_COMMIT=true
AQE_V3_BLOCK_ON_CRITICAL=true
```

### Background workers (MCP server)

The MCP server (`aqe-mcp`) starts a background worker daemon and the
QualityDaemon after it is ready. These variables control them. They are read
from the MCP server's environment, for example the `env` block that
`aqe init` writes into `.mcp.json`. `aqe daemon start` reads
`AQE_WORKERS_ENABLED` too: when it is off, the command prints
`Background workers are disabled (...); QE Quality Daemon not started` and
exits with code 0, the same as a successful start, so a script cannot tell the
two apart from the exit code alone.

| Variable | Default | Effect |
|----------|---------|--------|
| `AQE_WORKERS_ENABLED` | `true` (unset) | `false`, `0`, `off` or `no` starts neither the worker daemon nor the QualityDaemon, and `aqe daemon start` exits (code 0) without starting. Any other value, or unset, starts both. `aqe init --no-database` writes `false`. |
| `AQE_DISABLED_WORKERS` | empty | Comma-separated worker ids to skip, for example `learning-consolidation,security-scan`. Case does not matter. Unknown ids are reported on stderr when the workers start, and ignored. |
| `AQE_DREAM_INSIGHTS_RETENTION_DAYS` | `30` | The `learning-consolidation` worker moves unapplied `dream_insights` rows older than this many days to `dream_insights_archive`. `0`, `off`, `false`, `no`, `disable`, `disabled`, `none` or `never` disables the sweep. An empty or whitespace-only value counts as unset, so the 30-day default applies. Any other value that is not a whole number from 1 to 36500 is rejected with a warning on stderr, and the sweep stays off. |

#### Worker daemon (`start-daemon.cjs`)

`.agentic-qe/workers/start-daemon.cjs`, written by `aqe init`, runs the MCP
server in the background with no client attached, only to host the workers.
It sets `AQE_MCP_DAEMON=1` for that process. The server writes its output to
`.agentic-qe/workers/daemon.log` and logs a `Daemon heartbeat` line there every
minute with the worker run counts. Stop it with
`node .agentic-qe/workers/stop-daemon.cjs`, which sends SIGTERM.

`daemon.log` is capped (#1207). On each heartbeat the server checks its size;
once it is over the cap the server copies it to `daemon.log.1`, replacing the
previous copy, and empties `daemon.log`, which it keeps writing. The script does
the same, by renaming, for an oversized log when it starts. The two files
together stay near twice the cap, plus whatever is logged between two
heartbeats. Neither file is ever written through a symlink.

| Variable | Default | Effect |
|----------|---------|--------|
| `AQE_MCP_DAEMON` | unset | `1`, `true`, `yes` or `on`: daemon mode. The server keeps running when its stdin closes and stops only on SIGTERM or SIGINT. Without it, a stdio MCP server exits when its stdin closes, so it never outlives the client that started it (#513). The setting is honoured only when stdin is not a pipe or socket, which an MCP client always uses, so it has no effect on a server started by Claude Code or another client; the server logs a warning and keeps the normal behaviour. You do not need to set it yourself. |
| `AQE_DAEMON_LOG_MAX_SIZE` | `5M` | Size at which `daemon.log` is rotated to `daemon.log.1`: bytes, or a number with a `K`, `M` or `G` suffix (binary units, an optional trailing `B` is allowed), at least 1024 bytes. `0`, `off`, `false`, `no`, `none`, `disable` or `disabled` turns rotation off. Any other value is rejected with a warning in `daemon.log`, and the 5M default applies. |
| `AQE_DAEMON_HEARTBEAT_SECONDS` | `60` | Seconds between two `Daemon heartbeat` lines, which is also how often the size of `daemon.log` is checked. A whole number from 1 to 86400; any other value is rejected with a warning in `daemon.log`, and 60 applies. |

Scripts written by an older `aqe init` (3.15.11 and earlier) do not set
`AQE_MCP_DAEMON`, and their daemon exits within seconds of starting. Re-run
`aqe init` in the project to rewrite the script.

Worker ids: `test-health`, `coverage-tracker`, `flaky-detector`,
`security-scan`, `quality-gate`, `learning-consolidation`,
`defect-predictor`, `regression-monitor`, `performance-baseline`,
`compliance-checker`, `heartbeat-scheduler`.

The `dream_insights` sweep never runs on the first tick after the server
starts, so a short MCP session never moves insights. It runs from the next
scheduled tick, 30 minutes later. Each sweep copies the rows to
`dream_insights_archive` (with an `archived_at` time), reads the copies back,
and only then deletes them from `dream_insights`, all in one transaction. If
the copies do not match, nothing is deleted. Each sweep is logged on stderr,
for example
`[AQE] dream_insights retention: moved 3 unapplied insight(s) older than 30 days to dream_insights_archive`.
Set `AQE_DREAM_INSIGHTS_RETENTION_DAYS=off` to keep every insight in
`dream_insights`.

`dream_insights_archive` has no retention of its own and grows by the rows
each sweep moves. Each copy has its own `archive_id`, so an insight that is
swept again later keeps both copies. To trim the archive by hand, stop the
MCP server, back up `.agentic-qe/memory.db`, then run for example:

```bash
sqlite3 .agentic-qe/memory.db \
  "DELETE FROM dream_insights_archive WHERE archived_at < datetime('now', '-365 days');"
```

```bash
# Keep workers but never move dream insights
AQE_DREAM_INSIGHTS_RETENTION_DAYS=off

# Keep workers but skip the learning-consolidation worker
AQE_DISABLED_WORKERS=learning-consolidation

# No background workers at all
AQE_WORKERS_ENABLED=false
```

### Dream cycles

Dream cycles write `dream_cycles`, `dream_insights`, `concept_nodes` and
`concept_edges`. Any long-lived AQE process (the MCP server, the worker daemon)
starts a dream scheduler that runs them on its own, and `AQE_WORKERS_ENABLED`
does not stop it. Use these variables instead. They are read from the
environment of the process that would dream, for example the `env` block in
`.mcp.json` and the shell that runs `aqe`.

Switches accept `false`, `0`, `off`, `no`, `none`, `disable` or `disabled`
for off, and `true`, `1`, `on`, `yes`, `enable` or `enabled` for on. Case and
surrounding spaces do not matter. Unset or empty means the default.

| Variable | Default | Effect |
|----------|---------|--------|
| `AQE_DREAM_SCHEDULER_ENABLED` | on | Off stops automatic dreams and the automatic learning writes that go with them. The dream scheduler does not start, or does not schedule anything. The `learning-consolidation` worker skips its dream step. Nothing triggers a dream from hooks or events. `aqe hooks post-task` stops applying pending dream insights to `qe_patterns` after a successful task. Hook JSON reports `"dreamReason": "disabled-by-policy"`. Explicit requests (`aqe learning dream`, the MCP tool `qe/learning/dream`) still run. Any value that is neither on nor off also turns automatic dreams off, and a one-line warning on stderr names the value the first time a process reads it. |
| `AQE_DREAM_EXECUTION` | enabled | `disabled` (or another off value) refuses every dream, explicit or automatic. `aqe learning dream` and `qe/learning/dream` fail with `Dream cycles are disabled by operator policy (AQE_DREAM_EXECUTION="disabled"); no dream ran and nothing was written.` Both also report `"code": "DREAM_EXECUTION_DISABLED"` (the CLI with `--json`). No dream table is written. Everything `AQE_DREAM_SCHEDULER_ENABLED=false` stops is stopped too. Reading past dreams (`--status`, `--history`, `--insights`, MCP `status`/`history`/`insights`) still works and writes nothing; the sweep that marks abandoned cycles as interrupted is skipped. Any value that is neither on nor off counts as `disabled`; the error names it, and so does a one-line warning on stderr the first time a process reads it. |
| `AQE_DREAM_SCHEDULE_INTERVAL_MS` | `3600000` | Time between timed dreams, in whole milliseconds from 60000 to 2147483647. Whatever the interval, two timed dreams stay at least 5 minutes apart, counted from the start of the last attempt, failed attempts included. |
| `AQE_DREAM_EXPERIENCE_THRESHOLD` | `20` | Recorded task experiences that trigger a dream, a whole number from 1 to 1000000. |
| `AQE_DREAM_ON_QUALITY_FAILURE` | on | Off stops the dream that runs after a failed quality gate. |

The last three apply to the dream scheduler and win over the values a caller
configures in code. A value that cannot be read is ignored with a warning, and
the default applies.

Two explicit actions still write while `AQE_DREAM_EXECUTION=disabled`, because
neither runs a dream:

- Applying an existing insight (`aqe learning dream --apply <id>`, MCP
  `qe/learning/dream` with `action: "apply"`) marks it applied and adds a
  pattern to `qe_patterns`.
- Importing a brain export (`aqe brain import`) restores the dream tables it
  contains.

```bash
# Dreams only when someone asks for one
AQE_DREAM_SCHEDULER_ENABLED=false

# No dreams at all
AQE_DREAM_EXECUTION=disabled
```

### Outbound URLs

Requests to a URL that a tool caller, an agent, a contract or the daemon
configuration supplies go through one outbound URL guard
([GHSA-q33v-689r-jq7c](https://github.com/proffesor-for-testing/agentic-qe/security/advisories/GHSA-q33v-689r-jq7c)).
It resolves every DNS record, connects only to the addresses it checked, and
checks every redirect hop again.

| Variable | Default | Effect |
|----------|---------|--------|
| `AQE_ALLOW_PRIVATE_OUTBOUND_URLS` | unset | `1` or `true` lets these requests reach loopback and private networks (RFC 1918, CGNAT, IPv6 ULA and similar), whether the URL names them or a DNS name or redirect leads there. Link-local and cloud metadata addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, ...) stay refused. The caller that supplies the URL cannot set it. |

Without the variable:

| Caller | Loopback named in the URL (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`) | Other private networks, or loopback through DNS or a redirect |
|--------|------|------|
| DAST (`security_scan_comprehensive` with `targetUrl`, the security-audit DAST phase) | allowed; DAST only sends GET and OPTIONS | refused, code `DAST_TARGET_BLOCKED` |
| Chaos, load and performance probes (HTTP, metric and TCP probes, rollback and `/_chaos/*` endpoints, load test targets) | allowed, any method | refused |
| Contract provider verification | allowed for GET, HEAD and OPTIONS | refused |
| Quality daemon webhook (`aqe daemon start` and the MCP server's background workers alike) | refused | refused |

```bash
# Scan or load-test an app on the local network, not only on localhost
AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1
```

## Per-Domain Configuration

Configure individual domains:

```yaml
v3:
  domainConfig:
    test-generation:
      defaultFramework: jest
      coverageTarget: 90
      patterns:
        - describe-it
        - arrange-act-assert

    coverage-analysis:
      algorithm: sublinear
      riskWeighted: true
      samplingConfidence: 0.95

    security-compliance:
      standards:
        - soc2
        - gdpr
      severityThreshold: high
```

## Project-Specific Overrides

Create `.agentic-qe/project.yaml` for project-specific settings:

```yaml
# Overrides for this specific project
project:
  name: my-app
  language: typescript
  framework: react

  testFramework: jest
  testDir: tests/
  sourceDir: src/

  coverage:
    exclude:
      - "**/*.d.ts"
      - "**/migrations/**"
      - "**/generated/**"

  security:
    exclude:
      - "tests/**"
      - "scripts/**"
```

## Configuration Precedence

Settings are applied in this order (later overrides earlier):

1. Default values
2. `.agentic-qe/config.yaml`
3. `.agentic-qe/project.yaml`
4. Environment variables
5. CLI arguments

## Validation

Validate your configuration:

```bash
# Check config
aqe-v3 config validate

# Show effective config
aqe-v3 config show --resolved
```

## Configuration Schema

Full JSON Schema available at:
```
v3/src/shared/schemas/config.schema.json
```

## Migration from v2

If you have a v2 config:

```bash
# Migrate v2 config to v3
aqe-v3 config migrate --from .agentic-qe/config.yaml
```

This will:
1. Convert v2 settings to v3 format
2. Add new v3-specific settings
3. Preserve compatible settings
4. Create backup of original
