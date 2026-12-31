# Changelog: agentic-qe-fleet

Newest first. One `## <version> — <date>` heading per version, then `feat:`, `fix:`, `breaking:` and `chore:` bullets. Since 3.15.0 the plugin version tracks the `agentic-qe` npm package version (see [ADR-0001](docs/adrs/0001-agentic-qe-fleet-contract.md)). Built from git history.

## 3.17.4 — 2026-12-31

- chore: MCP server pin and mod version move to `agentic-qe@3.17.4` (interrupted visual baseline saves recover and unrunnable comparisons report not measured, nested pipeline stage params and a real YAML reader for pipelines, workflow runs no longer change their own definition, outbound URLs from tool callers are validated, dependency security updates; see the root CHANGELOG).

## 3.17.3 — 2026-12-30

- chore: MCP server pin and mod version move to `agentic-qe@3.17.3` (real visual regression with screenshots and pixel diffs, baselines per `baselineDir`, per-agent `agent_metrics` and `agent_status`, quality daemon CI alerts across restarts, stable agent-testing verdicts; see the root CHANGELOG).

## 3.17.2 — 2026-12-28

- chore: MCP server pin and mod version move to `agentic-qe@3.17.2` (real `aqe_health` storage state on a fresh server, no fake Vibium fallback results, honest agent-trace import, `requirements_validate` reads directories, qe-browser checks assertions up front; see the root CHANGELOG).

## 3.17.1 — 2026-12-25

- chore: MCP server pin and mod version move to `agentic-qe@3.17.1` (MCP tools check their inputs, no invented responsive or Vibium results, honest trace import and eval exit codes; see the root CHANGELOG).

## 3.17.0 — 2026-12-24

- chore: MCP server pin and mod version move to `agentic-qe@3.17.0` (no invented visual or MCP results, `aqe test schedule` runs real tests, caller errors on bad input, visual baselines found again, eval run records, guards and MCP contract goldens; see the root CHANGELOG).

## 3.16.1 — 2026-12-21

- chore: MCP server pin and mod version move to `agentic-qe@3.16.1` (dangerous-command check and file guard read the real hook event, no auto-approval of commands and edits, honest Antigravity command outcomes, `code_impact` MCP tool, absolute paths from MCP `code_index`; see the root CHANGELOG).

## 3.16.0 — 2026-12-18

- chore: MCP server pin and mod version move to `agentic-qe@3.16.0` (Google Antigravity support, brain import hardening, clean pattern text in MCP learning tools, honest change-impact risk, timestamp and Windows path fixes; see the root CHANGELOG).

## 3.15.28 — 2026-12-14

- chore: MCP server pin and mod version move to `agentic-qe@3.15.28` (learned pattern text cleaned and capped before it reaches model context, re-index triggers keep pattern search in step after imports and downgrades, quality daemon CI alerts and unknown health; see the root CHANGELOG).

## 3.15.27 — 2026-12-11

- chore: MCP server pin and mod version move to `agentic-qe@3.15.27` (npx and npm run without a shell on Windows at every runtime site, skill evals built from each skill's own SKILL.md, dream gap check fixes; see the root CHANGELOG).

## 3.15.26 — 2026-12-10

- fix: the advisor helper's npx fallback works on Windows, using npm's `npx-cli.js` with the current Node binary instead of the `npx.cmd` shim (#1528).
- fix: the advisor helper's npx fallback runs from a private per-user directory, so the project's `.npmrc`, a committed `node_modules` or a planted `node_modules/.bin` can't change what runs. The helper uses the same project-root rules as the CLI (#1534).
- chore: MCP server pin and mod version move to `agentic-qe@3.15.26` (MCP advisor runs its own CLI, dream cycles can be turned off, vector index limited to the active embedding model; see the root CHANGELOG).

## 3.15.25 — 2026-12-01

- fix: the advisor step in qe-coverage-specialist, qe-fleet-commander and qe-test-architect works in a plugin-only install. The plugin ships `helpers/advisor-call.cjs`, called through `${CLAUDE_PLUGIN_ROOT}`, and its npx fallback runs `agentic-qe` instead of the unrelated `aqe` package (#1506).
- fix: skills, agents and commands no longer link to skills or `.claude/` files the plugin doesn't ship; run history lives at `.agentic-qe/run-history/<skill>.json`, and CI checks every link from a plugin-only install (#1494, #1506).
- chore: MCP server pin and mod version move to `agentic-qe@3.15.25` (hooks learn real outcomes from the Claude Code payload, no store created before `aqe init`, MCP session journal fixes; see the root CHANGELOG).

## 3.15.24 — 2026-11-27

- chore: MCP server pin and mod version move to `agentic-qe@3.15.24` (`aqe prove` and routing metrics report only measured results, Claude Flow bridges call real ruflo commands, shipped skill links fixed, published types check with `skipLibCheck: false`; see the root CHANGELOG).

## 3.15.23 — 2026-11-24
- fix: Codex no longer warns that the plugin hooks file is invalid. The mod manifest moved to `hooks/aqe-mod.json` (referenced from `.claude-plugin/plugin.json`), and a new `.codex-plugin/plugin.json` declares no hooks (#1475).
- chore: MCP server pin and mod version move to `agentic-qe@3.15.23` (measured quality gate bound to the gated commit, a real `accessibility_test` audit that runs the requested standard, `aqe quality-gate` works in user projects, portable skill hooks; see the root CHANGELOG).

## 3.15.22 — 2026-11-20
- fix: the MCP server launches with `npx -y --allow-scripts=better-sqlite3,hnswlib-node`, so npm 12 builds the native SQLite module and `fleet_init` works (#1466).
- fix: the `/aqe-*` commands call only ruflo commands and flags that ruflo 3.76.0 has (#1417).
- chore: MCP server pin and mod version move to `agentic-qe@3.15.22` (no duplicate cloud experiences from `aqe sync`, pinned ruflo MCP entry, Kiro skill files, no tinyglobby/picomatch, smaller package; see the root CHANGELOG).

## 3.15.21 — 2026-11-17
- chore: MCP server pin and mod version move to `agentic-qe@3.15.21` (`aqe learning unmark` and revocation of patterns whose measured runs mostly fail, no unproven memory entries in the test-generation LLM prompt, package types under node16/nodenext, `aqe sync` and learning export/import fixes; see the root CHANGELOG). No other plugin changes.

## 3.15.20 — 2026-11-12
- fix: the `/aqe-*` commands run `npx ruflo@3.76.0` instead of a floating Claude Flow dist-tag (#1404).
- chore: MCP server pin and mod version move to `agentic-qe@3.15.20` (test generation applies only trusted patterns, `aqe sync` uploads each claude-flow memory and Q-learning pattern, more MCP tools refuse hardlinked files; see the root CHANGELOG).

## 3.15.17 — 2026-10-28
- chore: MCP server pin and mod version move to `agentic-qe@3.15.17` (pytest suites run and count as measured outcomes, Copilot reloads AQE tools after an upgrade, the same embedding model keeps its space after a restart and a different model is refused, Ollama MiniLM search and better text-match ranking; see the root CHANGELOG). No other plugin changes.

## 3.15.16 — 2026-10-27
- chore: MCP server pin and mod version move to `agentic-qe@3.15.16` (a locked memory.db no longer freezes the MCP server, measured or "not measured" accessibility results, monorepo test runs use each package's config, code search covers every indexed file, bounded embedder waits and per-embedding-space experience comparison; see the root CHANGELOG). No other plugin changes.

## 3.15.15 — 2026-10-26
- chore: MCP server pin and mod version move to `agentic-qe@3.15.15` (`aqe init` no longer pre-approves or launches `@anthropics/agentic-qe` and removes it on re-init, GHSA-chjc-8q37-52fg; Agent Booster WASM ships in the package; a dream no longer freezes the MCP server on a locked database; see the root CHANGELOG). No other plugin changes.

## 3.15.14 — 2026-10-26
- chore: MCP server pin and mod version move to `agentic-qe@3.15.14` (RVF brain export on large databases, safe checkpoint hook, opt-in learning-table retention and `aqe learning prune`, no overall quality score with unmeasured metrics, chaos faults that never ran reported as not executed, compaction keeps its summary; see the root CHANGELOG). No other plugin changes.

## 3.15.13 — 2026-10-25
- chore: MCP server pin and mod version move to `agentic-qe@3.15.13` (experience index no longer capped at 10,000 in the bundles, real cross-domain transfer gate, unmeasured instead of guessed quality, accessibility, DAST, registry and dotCover results, code search over `code_index`, pollable `task_status`; see the root CHANGELOG). No other plugin changes.

## 3.15.12 — 2026-10-23
- chore: MCP server pin and mod version move to `agentic-qe@3.15.12` (coverage verdicts need complete, current evidence; `task_orchestrate` coverage tasks work; worker daemon stays up with a capped log; text-only fallback and background retry when the embedder fails; wider redaction; patched Node; see the root CHANGELOG). No other plugin changes.

## 3.15.11 — 2026-10-22
- chore: MCP server pin and mod version move to `agentic-qe@3.15.11` (database errors explained on npm 12, works without an embedder, MCP schemas accepted by VS Code Copilot, retry and eval-dedup fixes, confined and redacted reads; see the root CHANGELOG). No other plugin changes.

## 3.15.10 — 2026-10-19
- chore: MCP server pin and mod version move to `agentic-qe@3.15.10` (request paths confined to the project, redacted test failures, real handlers and verdicts for fleet runs, dream writes in one transaction, non-blocking git and metric tools, measured-only learning success rate; see the root CHANGELOG). No other plugin changes.

## 3.15.9 — 2026-10-17
- chore: MCP server pin and mod version move to `agentic-qe@3.15.9` (no tasks stuck in `running`, measured-only test and learning metrics, non-blocking test runs, code indexing confined to the project; see the root CHANGELOG). No other plugin changes.

## 3.15.8 — 2026-10-16
- chore: MCP server pin and mod version move to `agentic-qe@3.15.8` (acknowledged memory writes kept during dreams, `AQE_WORKERS_ENABLED=false` honoured, no startup dream-insight sweep, learning pattern reads, retry and coverage path fixes; see the root CHANGELOG). No other plugin changes.

## 3.15.7 — 2026-10-15
- chore: MCP server pin and mod version move to `agentic-qe@3.15.7` (failed advisory lookups never read as clean, measured-only background workers, quality-gate, coverage, retry, init and backup fixes; see the root CHANGELOG). No other plugin changes.

## 3.15.6 — 2026-10-13
- chore: MCP server pin and mod version move to `agentic-qe@3.15.6` (measured-only coverage, quality and learning; store isolation; init and CLI fixes; see the root CHANGELOG). No other plugin changes.

## 3.15.5 — 2026-10-12
- chore: MCP server pin and mod version move to `agentic-qe@3.15.5` (honest coverage and quality results, code-index project root; see the root CHANGELOG). No other plugin changes.

## 3.15.4 — 2026-10-12
- chore: MCP server pin and mod version move to `agentic-qe@3.15.4` (CRDT, caching, GOAP, test-count and schedule fixes; see the root CHANGELOG). Guard timing tests now have CI headroom (#990); the guard itself is unchanged.

## 3.15.3 — 2026-10-11
- chore: MCP server pin and mod version move to `agentic-qe@3.15.3`, which brings the package fixes listed in the root CHANGELOG (Windows hooks, timeouts on stalled servers, crash-safe session journal and more). No other plugin changes.

## 3.15.2 — 2026-10-10
- fix: aqe-mod `status.json` reports the plugin version as `modVersion`, not a hard-coded `0.1.0` (#923). `hooks/version.ts` is generated by `scripts/sync-plugin-versions.cjs` (the npm `version` hook), and `--check`, `smoke.sh` and `smoke-mod.sh` fail on drift.
- fix: aqe-mod guard counts and the last refusal survive the session that made them (#924). `status.json` adds `totals: {calls, blocked, flagged, since}` across sessions, and `lastRefusal: {atMs, tool, outcome, reason}` with the reason cut to 200 characters and never the command. The per-session counters are unchanged, and the file stays `version: 1`. A missing or corrupt file starts the totals from zero and never affects a tool call. Sessions running side by side add to the totals instead of overwriting them.
- feat: `/aqe-mod status` shows `this session:`, `all sessions:` and the last refusal (time, tool, outcome, reason).
- fix: aqe-mod status file: never follow symlinks. The mod checks `.claude-flow`, `.claude-flow/aqe-mod` and `status.json` with `$.fs.stat` before every read and write. If any of them is a symbolic link or not a folder or regular file, it neither reads nor writes the file, and `/aqe-mod status` says why.
- fix: aqe-mod status file contents are validated when read back. Times past now plus one day are dropped, and `/aqe-mod status` prints `unknown` for a time it cannot show. A last refusal whose reason is not the guard's is dropped. Stored reasons keep the verb and only the `.agentic-qe/...` part of a path (otherwise `<path>`).
- chore: `sync-plugin-versions.cjs --check` names `hooks/version.ts` and what it expected when that file drifts or was edited by hand.

## 3.15.1 — 2026-10-10
- fix: aqe-mod guard now refuses the bypasses that the post-merge adversarial review of 3.15.0 confirmed: shell keywords before the verb (`then rm`, `do rm`, `! rm`), brace expansion (`memory.db{,-wal,-shm}`), interpreter one-liners with several arguments and the destructive APIs they missed (`fs.rm`, `rename`, `copyFile`, `open(..., 'w')`, `os.replace`, pathlib, Perl/Ruby/PHP/Deno/Bun), `cd .agentic-qe && rm ./memory.db`, combined shell flags (`bash -lc`, `sh -ec`, `zsh -c`), git global options (`git -C . clean -fdx`, `git -C .agentic-qe rm`), `git clean -e` excludes that do not keep the data, sqlite3 `.backup`/`.save`/`.output`/`.once` onto a store, `ALTER TABLE ... DROP`, `$(pwd)/.agentic-qe/...`, and `find . -name '*.db' -delete` from the project root
- fix: aqe-mod guard refuses what a second adversarial review found: `find` deleting `.agentic-qe` by name or path (`find . -name .agentic-qe -exec rm -rf {} +`, `-path "*agentic*" -delete`), `find ... | xargs rm`, `rimraf`/`del`/`trash`, ANSI-C quoting (`rm $'\x2eagentic-qe/memory.db'`), substitutions nested past the reader's depth, `sqlite3 "file:...?mode=rw"`, `DELETE/**/FROM`, quoted identifiers hiding a literal, `coproc NAME { rm ...; }`, and directory restores into `.agentic-qe` (`cp -r backup/.agentic-qe ./`, `rsync -a backup/ .agentic-qe/`)
- fix: aqe-mod guard refuses when it cannot prove the store is untouched (third review): unresolved `$NAME`/`${...}`/`$@`/`$(...)` in a path read as `*` and `${X:-w}` as `w` or `*`; `find` exclusions count only in exact `-prune -o` / `-not -path '.../*'` forms without `-depth`; every `-exec` is read past wrappers (`-exec sudo rm`, `-exec git rm`); POSIX bracket classes, `[!]x]`, extglob and `shopt -s dotglob` globs; `$"..."`, braces in partly quoted words, `busybox rm`, `find ..`/`~`/`"$HOME"`, here-strings into `xargs`, `parallel rm`
- fix: aqe-mod guard reads command substitutions by what they may print (fourth review): `$(find ...)`, `$(ls -A)`, `$(git ls-files -o)` and opaque producers (`$(cat list)`, `base64 -d`) may yield the store, in arguments, `DB=$(...)` bindings, `for f in $(...)`, `< <(...)` feeding `read` and `... | xargs rm`; `bash -c`/`eval` of a wholly unknown script is refused
- fix: aqe-mod guard reads PowerShell pipelines (`gci .agentic-qe *.db | ri`, recursive listings piped into Remove-Item), `iex`/`Invoke-Expression`, `& { ... }`, `Start-Process -ArgumentList` and `New-Item -Force`
- fix: aqe-mod guard: `-prune` never counts with `-delete` (BSD `-d`), and exclusions count only as exact conjuncts; `find -exec` is judged by its verb (so `-exec grep -l rm {}` and `-exec cp {} /tmp/backup/` pass), with `git rm`, `sh -c` text and SQLite clients judged on what they do; UPDATE, `.read`, `sqlite3 db < file`, unterminated heredocs, `VACUUM INTO`, `sqlite-utils`, `litecli`, `sponge`, `awk -i inplace`, `tar -x -C`/`unzip -d` into `.agentic-qe`, `rimraf@5`, `shx rm`, `pnpm exec`, and `cd $(...)` to an unresolved directory are refused; values longer than 4 KiB are read as `*`
- fix: aqe-mod guard (fifth review): a substitution's or pipeline's `find` is judged on everything it prints (`$(find . -name '*.db' -o -name '*.tmp')`); arrays, `mapfile`/`readarray` and `${arr[@]}` carry what a substitution may yield; `git status` and `$(< file)` may print the store; an unknown prefix may be empty (`"$X.agentic-qe"`); bracket globs stay whole in substitutions (`$(echo .[a-z]*)`); only a literal `find -path` narrows; PowerShell variables, splats, `foreach`, `.Delete()`, `-Force`/`-Hidden` listings, `sl .agentic-qe`, `pwsh -c`, `Start-Process` comma lists and `wsl` are read; `which`, `command -v`, `npm config get cache` and similar tool paths pass
- fix: aqe-mod guard (sixth review): prefix assignments bind for `bash -c` (`D=.agentic-qe bash -c 'rm -rf $D'`, a regression since 6c8d8187); `+=` appends; array slices; here-strings and the expanded words of earlier pipeline stages feed `read`, `mapfile` and `xargs`; PowerShell `+=`, `(...)` arguments, `$var.Delete()`/`.MoveTo()` and `-OutVariable`; a `Where-Object` filter narrows a PowerShell feed only as a pure conjunction with a positive literal `-eq`/`-like` on Name or Extension that cannot match a store file (so `... | Where-Object Extension -eq '.tmp' | Remove-Item` passes, and `-or`/`-not` filters do not); `done <<< "$dbs"` feeds `while read` after `dbs=$(find ...)`
- fix: aqe-mod guard cost is bounded: globs are matched linearly (20 or 200 `*` no longer hang), the reader is linear in pipelines and redirects, commands over 256 KiB are refused unread, and a guard that threw or overran refuses the call without judging it again; variable expansion has a 256-result budget per word, brace expansion is linear with length/depth caps, and script literals are scanned linearly (every review bomb is judged in under 50 ms)
- feat: aqe-mod guard also reads Monitor and PowerShell tool commands (`Remove-Item`, `Move-Item`, `Set-Content`, `Out-File`, .NET file APIs, `cmd /c del`)
- fix: aqe-mod guard no longer refuses read-only lines that mention SQL or code words elsewhere (`ls .agentic-qe && grep -rn "DROP TABLE" src/`). SQL is checked only in `sqlite3` commands (`-readonly` exempt, string literals ignored), and code only in interpreter commands
- fix: aqe-mod guard allows backup-named copies next to the store (`.agentic-qe/memory-backup-20261009.db`) and script copies *from* the store (`shutil.copy('.agentic-qe/memory.db', '/tmp/x.db')`); every `.agentic-qe` stays protected, temp-directory fixtures included
- chore: aqe-mod guard split into focused modules (`shell.ts`, `braces.ts`, `glob.ts`, `context.ts`, `commands.ts`, `find.ts`, `verbs.ts`, `scripts.ts`, `powershell.ts`); the `.catch` fail-closed decision is the pure `fallbackVerdict`, now tested with notify mode; the attack/benign corpus grows from 95 to 525 cases (393 attacks, 132 benign); timing tests take the median of 5 runs against a 250 ms bound, plus timing tests on pathological inputs
- docs: README "As a mod" records the guard's decisions (restore flow and temp-fixture cleanup refused in enforce, `UPDATE` refused, `git clean -e`, size limits) and its limits

## 3.15.0 — 2026-10-09
- feat: aqe-mod function-hook mod (Claude Code ≥ 2.1.287): console status file `.claude-flow/aqe-mod/status.json`, `/aqe-mod` command (status, check, fleet, gate), and a tighten-only guard (on by default) refusing destructive operations on `.agentic-qe/*.db` / `*.rvf` learning data
- fix: ship `.mcp.json` inside the plugin so a marketplace install registers the `agentic-qe` MCP server (previously only the repo-root manifest declared it, and a marketplace install copies only `plugins/agentic-qe-fleet/`)
- fix: pin the MCP server to `agentic-qe@<plugin version>` instead of `@latest`
- fix: skills list the plugin-scoped MCP tool names (`mcp__plugin_agentic-qe-fleet_agentic-qe__*`) that an installed plugin actually exposes, alongside the `mcp__agentic-qe__*` names used by `aqe init` projects
- feat: `userConfig` option `guardMode` (off / notify / enforce) for the aqe-mod learning-data guard
- feat: `userConfig` options `llm_provider`, `max_budget_usd`, `memory_backend`, wired into the MCP server env (`AQE_LLM_PROVIDER`, `AQE_MAX_BUDGET_USD`, `AQE_MEMORY_BACKEND`)
- feat: contract ADR-0001, CHANGELOG, README Install / Requires / Compatibility / Namespace coordination / Verification sections
- fix: `scripts/smoke.sh` check 8 validates this plugin's own `.mcp.json` and its version pin, not the repo-root manifest
- breaking: plugin version jumps `0.1.0 → 3.15.0` (first released version that tracks the package) to track the npm package; `npm version` now bumps it via `scripts/sync-plugin-versions.cjs`

## 0.1.0 — 2026-04-30
The version stayed at 0.1.0 while these landed (2026-04-30 → 2026-10-04):
- chore: refresh AI model defaults and eval model IDs to the current generation
- feat: gate plugin skills as a strict body-mirror of `.claude/skills` (conservation guard)
- feat: machine-checkable smoke contract for the bundle (`scripts/smoke.sh`, #510 item 10)
- chore: migrate PACT → PACTS framework wording
- feat: initial slim bundle — 11 QE agents, 9 trust-tier-2/3 skills, 9 `/aqe-*` commands (released with agentic-qe v3.9.18)
