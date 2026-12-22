/**
 * MCP contract goldens — response normalizer.
 *
 * A golden stores the tool response AFTER these rules, so values that change
 * on every run (clocks, generated ids, durations, host resources, the fixture
 * path) do not fail the comparison while every other value still must match.
 * Every rule is listed in NORMALIZATION_RULES and printed by `--rules`; add a
 * rule here (with its reason) rather than weakening a single golden.
 */

const TIME_KEY = /^(timestamp|time|date|ts|at|lastSeen|lastActivity|lastHeartbeat|lastUpdate|lastUsed|lastRun|lastAccess(ed)?|lastChecked|nextRun|expiresAt?|expiry|.*At|.*Time(stamp)?|.*Date)$/i;
const DURATION_KEY = /(duration|elapsed|latency|uptime|executionTime|processingTime|responseTime|.*Ms|.*_ms|.*Millis|.*Seconds|ttfb)$/i;
const ID_KEY = /^(id|.*Id|.*_id|.*Ids|uuid|correlationId|requestId|sessionId|nonce|hash|.*Hash|checksum|signature)$/;
const RESOURCE_KEY = /^(heapUsed|heapTotal|rss|external|arrayBuffers|memoryUsage|memoryMB|memoryBytes|cpu|cpuUsage|cpuPercent|loadAverage|freeMemory|totalMemory|pid|port|fileSize|sizeBytes|dbSizeBytes|bytes|.*SizeBytes|.*SizeMB|.*Bytes)$/;

const ISO_DATE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g;
const ISO_DATE_ONE = new RegExp(`^${ISO_DATE.source}$`);
const UUID = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const RESULT_FILE_STAMP = /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}_[0-9a-f]{6,16}-[0-9a-f]{4,8}/g;
const EPOCH_MS_IN_TEXT = /\b1[6-9]\d{11}\b/g;
const GENERATED_ID = /\b([a-z][a-z0-9]*(?:[-_][a-z0-9]+)*?)[-_](?:1[6-9]\d{11})(?:[-_][a-z0-9]{3,12})?\b/gi;
const RANDOM_SUFFIX_ID = /\b([a-z]+(?:[-_][a-z]+)*)[-_](?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{6,12}\b/g;
const DURATION_TEXT = /\b\d+(\.\d+)?\s?(ms|milliseconds|s|seconds)\b/g;

export const NORMALIZATION_RULES = [
  { rule: 'fixture-path', what: 'the fixture root path (also its realpath and JSON-escaped form) -> <ROOT>', why: 'each golden runs in a fresh temp directory' },
  { rule: 'home-path', what: 'the fixture HOME (<ROOT>/.home) -> <HOME>', why: 'HOME is redirected into the fixture' },
  { rule: 'repo-path', what: 'the checkout running the goldens -> <REPO>', why: 'differs per clone and CI runner' },
  { rule: 'time-keys', what: `string/number values under keys matching ${TIME_KEY} -> <time>`, why: 'wall clock' },
  { rule: 'duration-keys', what: `number values under keys matching ${DURATION_KEY} -> <duration>`, why: 'run-to-run timing' },
  { rule: 'id-keys', what: `string values under keys matching ${ID_KEY} -> <id>`, why: 'generated per call (uuid, counters with timestamps, hashes of time)' },
  { rule: 'resource-keys', what: `number values under keys matching ${RESOURCE_KEY} -> <resource>`, why: 'host memory/cpu/process/file-size facts' },
  { rule: 'iso-dates', what: 'ISO-8601 timestamps inside any string -> <iso-date>', why: 'wall clock embedded in text' },
  { rule: 'result-file-stamps', what: 'saved-result file stamps like 2026-12-21T12-59-42-709_6ca83010c41a-074239 -> <stamp>', why: 'saveResults names files by time and a random suffix' },
  { rule: 'uuids', what: 'UUIDs inside any string -> <uuid>', why: 'random ids embedded in text' },
  { rule: 'generated-ids', what: 'tokens like task-1766312345678-abc12 (prefix + epoch-ms [+ suffix]) -> <prefix>-<gen>', why: 'ids built from Date.now() and Math.random()' },
  { rule: 'epoch-ms', what: 'bare 13-digit epoch milliseconds inside strings -> <epoch-ms>', why: 'wall clock embedded in text' },
  { rule: 'duration-text', what: 'durations in text ("12ms", "1.5 s") -> <n><unit>', why: 'run-to-run timing in summaries' },
  { rule: 'random-suffix-ids (opt-in)', what: 'per-case `normalize: ["random-suffix-ids"]`: tokens like agent-x7k2p9 -> <prefix>-<rand>', why: 'only where a tool mints short random ids in free text' },
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createNormalizer({ root, repoRoot, options = [] }) {
  const replacements = [];
  const addPath = (path, token) => {
    if (!path) return;
    replacements.push([new RegExp(escapeRegExp(path), 'g'), token]);
    const escaped = JSON.stringify(path).slice(1, -1);
    if (escaped !== path) replacements.push([new RegExp(escapeRegExp(escaped), 'g'), token]);
  };
  // Longest first: HOME lives under the fixture root.
  addPath(`${root}/.home`, '<HOME>');
  addPath(root, '<ROOT>');
  addPath(repoRoot, '<REPO>');
  const randomSuffix = options.includes('random-suffix-ids');

  function normalizeString(value) {
    let out = value;
    for (const [pattern, token] of replacements) out = out.replace(pattern, token);
    out = out.replace(RESULT_FILE_STAMP, '<stamp>');
    out = out.replace(ISO_DATE, '<iso-date>').replace(UUID, '<uuid>');
    out = out.replace(GENERATED_ID, (_m, prefix) => `${prefix}-<gen>`);
    out = out.replace(EPOCH_MS_IN_TEXT, '<epoch-ms>');
    out = out.replace(DURATION_TEXT, (_m, _f, unit) => `<n>${unit}`);
    if (randomSuffix) out = out.replace(RANDOM_SUFFIX_ID, (_m, prefix) => `${prefix}-<rand>`);
    return out;
  }

  function normalize(value, key = '') {
    if (Array.isArray(value)) return value.map(item => normalize(item, key));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = normalize(v, k);
      return out;
    }
    if (typeof value === 'number') {
      if (TIME_KEY.test(key) && value > 1e9) return '<time>';
      if (DURATION_KEY.test(key)) return '<duration>';
      if (RESOURCE_KEY.test(key)) return '<resource>';
      return value;
    }
    if (typeof value === 'string') {
      if (TIME_KEY.test(key) && (ISO_DATE_ONE.test(value) || /^\d{10,13}$/.test(value))) return '<time>';
      if (ID_KEY.test(key) && value.length > 0) return '<id>';
      return normalizeString(value);
    }
    return value;
  }

  return normalize;
}
