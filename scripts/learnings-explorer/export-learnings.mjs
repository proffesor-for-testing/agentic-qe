#!/usr/bin/env node
/**
 * Export workspace learnings (AQE and ruflo, separately) as datasets for the
 * learnings map (map.html) and the locally patched RuVector Explorer search demo
 * (see patch-explorer.mjs).
 *
 * READ-ONLY: every database is opened with { readOnly: true }. Nothing is written
 * back to memory.db or the ruflo AgentDB. Output goes to --out only.
 *
 * Usage:
 *   node scripts/learnings-explorer/export-learnings.mjs --source aqe
 *   node scripts/learnings-explorer/export-learnings.mjs --source ruflo
 *   node scripts/learnings-explorer/export-learnings.mjs --source all [--clean] [--max 10000]
 *
 * Options:
 *   --source aqe|ruflo|all   which store(s) to export (default: all, one file each)
 *   --aqe-db <path>          default: $AQE_MEMORY_PATH or .agentic-qe/memory.db
 *   --ruflo-db <path>        default: .swarm/agentdb-memory.db
 *   --out <dir>              default: .agentic-qe/learnings-explorer/data
 *   --max <n>                cap on exported points (explorer limit 10000)
 *   --dims <n>               PCA target dimension (explorer uses 32)
 *   --clean                  drop "noise:*" and "inactive:*" rows instead of exporting them as groups
 *                            (inactive = AQE already deprecated the pattern / archived or merged the experience)
 *   --include-code-index     AQE: also export code-intelligence KG node vectors (a code index, not learnings)
 *
 * Each point is tagged with a group. Groups prefixed "noise:" are rows a quality
 * rule flagged (empty hook captures, synthetic test tasks, cross-domain pattern
 * copies, payload-only feedback). A <source>.report.json next to the dataset
 * records per-group counts, the rules applied, and the PCA variance retained.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);
const EMBED_DIM = 384;

function parseArgs(argv) {
  const a = { source: 'all', max: 10000, dims: 32, clean: false, includeCodeIndex: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = () => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`missing value for ${k}`);
      return x;
    };
    if (k === '--source') a.source = v();
    else if (k === '--aqe-db') a.aqeDb = v();
    else if (k === '--ruflo-db') a.rufloDb = v();
    else if (k === '--out') a.out = v();
    else if (k === '--max') a.max = Number(v());
    else if (k === '--dims') a.dims = Number(v());
    else if (k === '--clean') a.clean = true;
    else if (k === '--include-code-index') a.includeCodeIndex = true;
    else if (k === '-h' || k === '--help') { a.help = true; }
    else throw new Error(`unknown option ${k}`);
  }
  if (!['aqe', 'ruflo', 'all'].includes(a.source)) throw new Error('--source must be aqe, ruflo or all');
  if (!Number.isInteger(a.max) || a.max < 100 || a.max > 10000) throw new Error('--max must be an integer 100..10000');
  if (!Number.isInteger(a.dims) || a.dims < 2 || a.dims > 128) throw new Error('--dims must be an integer 2..128');
  a.aqeDb = resolve(a.aqeDb || process.env.AQE_MEMORY_PATH || join(ROOT, '.agentic-qe/memory.db'));
  a.rufloDb = resolve(a.rufloDb || join(ROOT, '.swarm/agentdb-memory.db'));
  a.out = resolve(a.out || join(ROOT, '.agentic-qe/learnings-explorer/data'));
  return a;
}

// ---------- vector decoding ----------
function blobToVec(b) {
  if (!b || b.byteLength !== EMBED_DIM * 4) return null;
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  const f = new Float32Array(u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength));
  return isFinite(f[0]) ? f : null;
}
function jsonToVec(s) {
  try {
    const arr = JSON.parse(s);
    return Array.isArray(arr) && arr.length === EMBED_DIM ? Float32Array.from(arr) : null;
  } catch { return null; }
}

// ---------- labels ----------
const SECRET = /(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|cog_[A-Za-z0-9]{12,}|Bearer\s+[A-Za-z0-9._-]{12,}|(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+)/gi;
const clip = (s, n = 140) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim().replace(SECRET, '[redacted]');
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const toIso = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'number' || /^\d{12,}$/.test(String(v))) return new Date(Number(v)).toISOString();
  const d = new Date(String(v).includes('T') ? v : String(v).replace(' ', 'T') + 'Z');
  return isNaN(d) ? null : d.toISOString();
};

// ---------- AQE ----------
// Synthetic tasks written by test runs against the real DB (observed in this workspace).
const SYNTHETIC_TASK = [
  /^Generate tests for code \(\d+ chars\)$/,
  /^Analyze \/tmp\/nonexistent-/,
  /^Fix authentication timeout bug$/,
  /^Analyze src\/math\.ts$/,
  /^Execute [a-z-]+ task$/,
  /\/tmp\/(aqe|vitest)/,
];
const FIXTURE_PATTERN = [/\/tmp\//, /addanumbe/i, /^generate-tests sourceCode/, /^Used analyze-requirements -> implement-(jwt-)?validation/];

function collectAqe(db, opts) {
  const pts = [], spaces = {};
  const patterns = db.prepare(`SELECT p.id, p.name, p.domain, p.tier, p.confidence, p.usage_count, p.successful_uses,
      p.created_at, p.deprecated_at, e.embedding, e.space_id FROM qe_pattern_embeddings e JOIN qe_patterns p ON p.id = e.pattern_id`).all();
  for (const r of patterns) {
    const v = blobToVec(r.embedding); if (!v) continue;
    const sp = r.space_id || '(unattributed)'; spaces[sp] = (spaces[sp] || 0) + 1;
    let group = `pattern:${r.tier}`;
    // AQE's own lifecycle status wins over the heuristic noise rules
    if (r.deprecated_at) group = 'inactive:pattern-deprecated';
    else if (/\(from [a-z-]+\)/.test(r.name)) group = 'noise:pattern-cross-domain-copy';
    else if (FIXTURE_PATTERN.some((re) => re.test(r.name))) group = 'noise:pattern-fixture';
    pts.push({ v, group, kind: 'pattern', domain: r.domain, label: clip(r.name), t: toIso(r.created_at),
      meta: { tier: r.tier, conf: +(+r.confidence || 0).toFixed(2), uses: r.usage_count, ok: r.successful_uses } });
  }
  const exps = db.prepare(`SELECT id, task, agent, domain, source, success, quality, started_at, embedding, consolidated_into
      FROM captured_experiences WHERE embedding IS NOT NULL`).all();
  for (const r of exps) {
    const v = blobToVec(r.embedding); if (!v) continue;
    const task = String(r.task ?? '').trim();
    let group = `experience:${r.source || 'unknown'}`;
    const ci = r.consolidated_into;
    if (ci) group = `inactive:experience-${ci === 'archived' || ci === 'contradicted' ? ci : 'merged'}`;
    else if (/^(bash|edit):?$/.test(task)) group = 'noise:experience-empty-capture';
    else if (SYNTHETIC_TASK.some((re) => re.test(task))) group = 'noise:experience-synthetic-task';
    pts.push({ v, group, kind: 'experience', domain: r.domain, label: clip(task || '(empty)'), t: toIso(r.started_at),
      meta: { agent: clip(r.agent, 40), ok: r.success, q: +(+r.quality || 0).toFixed(2) } });
  }
  const sona = db.prepare(`SELECT id, type, domain, outcome_reward, outcome_success, usage_count, created_at, state_embedding
      FROM sona_patterns WHERE state_embedding IS NOT NULL`).all();
  for (const r of sona) {
    const v = blobToVec(r.state_embedding); if (!v) continue;
    pts.push({ v, group: `sona:${r.type}`, kind: 'sona', domain: r.domain, label: clip(`${r.type} · ${r.domain} · reward ${(+r.outcome_reward || 0).toFixed(2)}`),
      t: toIso(r.created_at), meta: { ok: r.outcome_success, uses: r.usage_count } });
  }
  if (opts.includeCodeIndex) {
    const kg = db.prepare(`SELECT id, embedding, metadata, created_at FROM vectors WHERE id LIKE 'code-intelligence:kg:node:%'`).all();
    for (const r of kg) {
      const v = blobToVec(r.embedding); if (!v) continue;
      let m = {}; try { m = JSON.parse(r.metadata || '{}'); } catch { /* keep empty */ }
      pts.push({ v, group: `code-index:${m.type || 'node'}`, kind: 'code-index', domain: 'code-intelligence', label: clip(m.name || r.id), t: toIso(r.created_at), meta: {} });
    }
  }
  return { pts, spaces };
}

// ---------- ruflo ----------
/** "cd x && FOO=1 npx --yes vitest run …" -> "npx vitest"; "git status" -> "git"; "npm run build" -> "npm run". */
function commandTool(cmd) {
  const seg = String(cmd).split(/&&|\|\||;|\|/).map((s) => s.trim()).find((s) => s && !/^cd\s/.test(s)) || '';
  const tok = seg.split(/\s+/).filter((t) => !/^[A-Z_][A-Z0-9_]*=/.test(t));
  if (!tok.length) return '(empty)';
  const head = tok[0].replace(/^.*\//, '');
  if (['npx', 'npm', 'pnpm', 'yarn', 'gh', 'ruflo', 'aqe'].includes(head)) {
    const sub = tok.slice(1).find((t) => !t.startsWith('-'));
    return sub ? `${head} ${sub.replace(/^.*\//, '').replace(/@[\d.^~]+$/, '')}`.slice(0, 32) : head;
  }
  return head.slice(0, 32);
}

function collectRuflo(db) {
  const pts = [];
  const rows = db.prepare(`SELECT id, key, namespace, content, type, embedding, embedding_dimensions, created_at, access_count
      FROM memory_entries WHERE embedding IS NOT NULL`).all();
  for (const r of rows) {
    const v = typeof r.embedding === 'string' ? jsonToVec(r.embedding) : blobToVec(r.embedding);
    if (!v) continue;
    let c = r.content, parsed = null;
    try { parsed = JSON.parse(c); } catch { /* plain text */ }
    let group = `${r.namespace}`, label = clip(c), domain = r.namespace;
    const meta = { key: clip(r.key, 60), hits: r.access_count };
    if (r.namespace === 'commands' && parsed?.command) {
      label = clip(parsed.command);
      domain = commandTool(parsed.command); // the tool that ran, so commands are not one undifferentiated domain
      group = parsed.success === false || (parsed.exitCode ?? 0) !== 0 ? 'commands:failed' : 'commands:ok';
      meta.exit = parsed.exitCode;
    } else if (r.namespace === 'feedback' && parsed && Object.keys(parsed).every((k) => ['taskId', 'success', 'quality'].includes(k))) {
      group = 'noise:feedback-payload-only'; // embedding of {taskId,success,quality} JSON: no semantic content
    }
    pts.push({ v, group, kind: r.namespace, domain, label, t: toIso(r.created_at), meta });
  }
  return { pts, spaces: { 'agentdb memory_entries (384-d)': pts.length } };
}

// ---------- sampling + PCA ----------
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function shuffle(arr, R) { for (let i = arr.length - 1; i > 0; i--) { const j = (R() * (i + 1)) | 0; [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; }

/** Dedupe identical vectors per group (empty captures collapse to one point + a count), then stratify to max. */
function sample(pts, max, R) {
  const byKey = new Map();
  for (const p of pts) {
    const h = createHash('sha1').update(Buffer.from(p.v.buffer)).update(p.group).digest('base64');
    const prev = byKey.get(h);
    if (prev) prev.dup = (prev.dup || 1) + 1; else byKey.set(h, p);
  }
  const uniq = [...byKey.values()];
  const groups = new Map();
  for (const p of uniq) (groups.get(p.group) || groups.set(p.group, []).get(p.group)).push(p);
  const perGroup = Object.fromEntries([...groups].map(([g, a]) => [g, a.length]));
  if (uniq.length <= max) return { out: shuffle(uniq, R), uniq: uniq.length, perGroup };
  // proportional allocation with a floor so small groups stay visible
  const floor = Math.min(50, Math.floor(max / (groups.size * 2)));
  let budget = max; const take = new Map();
  for (const [g, a] of groups) { const n = Math.min(a.length, floor); take.set(g, n); budget -= n; }
  const rest = [...groups].reduce((s, [g, a]) => s + a.length - take.get(g), 0);
  for (const [g, a] of groups) take.set(g, take.get(g) + Math.floor(((a.length - take.get(g)) / rest) * budget));
  const out = [];
  for (const [g, a] of groups) out.push(...shuffle(a, R).slice(0, take.get(g)));
  return { out: shuffle(out, R), uniq: uniq.length, perGroup };
}

/** Orthogonal (block power) iteration for the top-k principal axes. Returns projected, rescaled vectors. */
function pca(vectors, k, R) {
  const n = vectors.length, d = EMBED_DIM, mean = new Float64Array(d);
  for (const v of vectors) for (let j = 0; j < d; j++) mean[j] += v[j] / n;
  const C = new Float64Array(d * d);
  for (const v of vectors) {
    const c = new Float64Array(d); for (let j = 0; j < d; j++) c[j] = v[j] - mean[j];
    for (let a = 0; a < d; a++) { const ca = c[a]; if (!ca) continue; const row = a * d; for (let b = a; b < d; b++) C[row + b] += ca * c[b]; }
  }
  for (let a = 0; a < d; a++) for (let b = 0; b < a; b++) C[a * d + b] = C[b * d + a];
  let trace = 0; for (let a = 0; a < d; a++) trace += C[a * d + a];
  let Q = Array.from({ length: k }, () => Float64Array.from({ length: d }, () => R() - 0.5));
  const orth = (M) => { for (let i = 0; i < M.length; i++) { for (let j = 0; j < i; j++) { let p = 0; for (let x = 0; x < d; x++) p += M[i][x] * M[j][x]; for (let x = 0; x < d; x++) M[i][x] -= p * M[j][x]; } let s = 0; for (let x = 0; x < d; x++) s += M[i][x] ** 2; s = Math.sqrt(s) || 1; for (let x = 0; x < d; x++) M[i][x] /= s; } return M; };
  Q = orth(Q);
  for (let it = 0; it < 80; it++) {
    Q = orth(Q.map((q) => { const w = new Float64Array(d); for (let a = 0; a < d; a++) { let s = 0; const row = a * d; for (let b = 0; b < d; b++) s += C[row + b] * q[b]; w[a] = s; } return w; }));
  }
  let kept = 0;
  for (const q of Q) { let s = 0; for (let a = 0; a < d; a++) { let w = 0; for (let b = 0; b < d; b++) w += C[a * d + b] * q[b]; s += q[a] * w; } kept += s; }
  // uncentered projection keeps cosine meaningful; rescale so per-axis spread matches the explorer's synthetic data (~0.6)
  const proj = vectors.map((v) => Float32Array.from(Q, (q) => { let s = 0; for (let j = 0; j < d; j++) s += v[j] * q[j]; return s; }));
  let sd = 0; for (let j = 0; j < k; j++) { let m = 0, m2 = 0; for (const p of proj) { m += p[j]; m2 += p[j] * p[j]; } m /= n; sd += Math.sqrt(Math.max(0, m2 / n - m * m)); }
  const scale = 0.6 / ((sd / k) || 1);
  for (const p of proj) for (let j = 0; j < k; j++) p[j] *= scale;
  return { proj, varianceRetained: trace ? kept / trace : 0, scale };
}

// ---------- neighbours + 3D map layout (for map.html) ----------
/** Exact top-k cosine neighbours on the full 384-D embeddings. Returns { idx: Int32Array n*k, sim: Float32Array n*k }. */
function knn(vectors, k) {
  const n = vectors.length, d = EMBED_DIM, U = new Float32Array(n * d);
  vectors.forEach((v, i) => { let s = 0; for (let j = 0; j < d; j++) s += v[j] * v[j]; s = Math.sqrt(s) || 1; for (let j = 0; j < d; j++) U[i * d + j] = v[j] / s; });
  const idx = new Int32Array(n * k).fill(-1), sim = new Float32Array(n * k).fill(-2);
  const push = (i, j, s) => { // keep row i sorted descending; insertion into a tiny array
    const o = i * k; if (s <= sim[o + k - 1]) return;
    let p = k - 1; while (p > 0 && sim[o + p - 1] < s) { sim[o + p] = sim[o + p - 1]; idx[o + p] = idx[o + p - 1]; p--; }
    sim[o + p] = s; idx[o + p] = j;
  };
  for (let i = 0; i < n; i++) {
    const oi = i * d;
    for (let j = i + 1; j < n; j++) {
      const oj = j * d; let s = 0;
      for (let x = 0; x < d; x++) s += U[oi + x] * U[oj + x];
      push(i, j, s); push(j, i, s);
    }
  }
  return { idx, sim };
}

/**
 * UMAP-style layout in `dim` dimensions (3 for map.html): fuzzy kNN graph (per-point
 * bandwidth), then SGD with edge attraction and negative-sample repulsion.
 * Deterministic for a given seed; initialised from the first `dim` principal axes.
 */
function layout(nb, k, init, R, dim = 3, epochs = 400) {
  const n = init.length, a = 1.577, b = 0.895; // min_dist ≈ 0.1, spread 1
  const target = Math.log2(k), w = new Float32Array(n * k);
  for (let i = 0; i < n; i++) {
    const o = i * k; let rho = Infinity;
    for (let t = 0; t < k; t++) if (nb.idx[o + t] >= 0) rho = Math.min(rho, 1 - nb.sim[o + t]);
    let lo = 0, hi = Infinity, sg = 1;
    for (let it = 0; it < 64; it++) {
      let s = 0; for (let t = 0; t < k; t++) if (nb.idx[o + t] >= 0) s += Math.exp(-Math.max(0, 1 - nb.sim[o + t] - rho) / sg);
      if (Math.abs(s - target) < 1e-4) break;
      if (s > target) { hi = sg; sg = (lo + hi) / 2; } else { lo = sg; sg = hi === Infinity ? sg * 2 : (lo + hi) / 2; }
    }
    for (let t = 0; t < k; t++) if (nb.idx[o + t] >= 0) w[o + t] = Math.exp(-Math.max(0, 1 - nb.sim[o + t] - rho) / sg);
  }
  const edges = new Map(); // symmetrise: w = wij + wji - wij*wji
  for (let i = 0; i < n; i++) for (let t = 0; t < k; t++) {
    const j = nb.idx[i * k + t]; if (j < 0 || j === i) continue;
    const key = i < j ? i * n + j : j * n + i, prev = edges.get(key) || 0, x = w[i * k + t];
    edges.set(key, prev + x - prev * x);
  }
  const E = [...edges].map(([key, ww]) => [Math.floor(key / n), key % n, ww]);
  const Y = new Float32Array(n * dim);
  let mx = 0; for (const p of init) for (let c = 0; c < dim; c++) mx = Math.max(mx, Math.abs(p[c]));
  init.forEach((p, i) => { for (let c = 0; c < dim; c++) Y[i * dim + c] = (p[c] / (mx || 1)) * 10; });
  const clip = (g) => (g > 4 ? 4 : g < -4 ? -4 : g), diff = new Float64Array(dim);
  const d2of = (i, j) => { let s = 0; for (let c = 0; c < dim; c++) { diff[c] = Y[i * dim + c] - Y[j * dim + c]; s += diff[c] * diff[c]; } return s; };
  for (let ep = 0; ep < epochs; ep++) {
    const lr = 1 - ep / epochs;
    for (const [i, j, ww] of E) {
      if (R() > ww) continue;
      const d2 = d2of(i, j);
      if (d2 > 0) {
        const co = (-2 * a * b * Math.pow(d2, b - 1)) / (a * Math.pow(d2, b) + 1);
        for (let c = 0; c < dim; c++) { const g = clip(co * diff[c]) * lr; Y[i * dim + c] += g; Y[j * dim + c] -= g; }
      }
      for (let s = 0; s < 5; s++) {
        const m = (R() * n) | 0; if (m === i) continue;
        const e2 = d2of(i, m);
        const co = e2 > 0 ? (2 * b) / ((0.001 + e2) * (a * Math.pow(e2, b) + 1)) : 0;
        for (let c = 0; c < dim; c++) Y[i * dim + c] += (co ? clip(co * diff[c]) : c === 0 ? 4 : 0) * lr;
      }
    }
  }
  return Y;
}

// ---------- output ----------
const MAP_K = 10;
const b64 = (ta) => Buffer.from(ta.buffer, ta.byteOffset, ta.byteLength).toString('base64');

function writeDataset(name, collected, opts, dbPath) {
  const R = rng(214);
  const all = collected.pts;
  const counts = {};
  for (const p of all) counts[p.group] = (counts[p.group] || 0) + 1;
  const kept = opts.clean ? all.filter((p) => !/^(noise|inactive):/.test(p.group)) : all;
  if (kept.length < 10) throw new Error(`${name}: only ${kept.length} embedded rows after filtering — nothing useful to show`);
  const { out, uniq, perGroup } = sample(kept, opts.max, R);
  const { proj, varianceRetained, scale } = pca(out.map((p) => p.v), opts.dims, R);
  const groups = [...new Set(out.map((p) => p.group))].sort();
  const flat = new Float32Array(out.length * opts.dims);
  proj.forEach((p, i) => flat.set(p, i * opts.dims));
  const LK = 15, nb = knn(out.map((p) => p.v), LK);
  const MAP_DIM = 3, xyz = layout(nb, LK, proj, R, MAP_DIM);
  const nnIdx = new Uint16Array(out.length * MAP_K), nnSim = new Uint8Array(out.length * MAP_K);
  for (let i = 0; i < out.length; i++) for (let t = 0; t < MAP_K; t++) {
    nnIdx[i * MAP_K + t] = Math.max(0, nb.idx[i * LK + t]);
    nnSim[i * MAP_K + t] = Math.round(Math.max(0, Math.min(1, nb.sim[i * LK + t])) * 255);
  }
  const data = {
    schema: 3, source: name, exportedAt: new Date().toISOString(), dims: opts.dims, n: out.length,
    groups, varianceRetained: +varianceRetained.toFixed(4),
    vectors: b64(flat),
    // map.html: 3D layout (float32 x,y,z per point), top-k cosine neighbours on the full 384-D vectors (uint16 index, uint8 sim*255)
    map: { k: MAP_K, dim: MAP_DIM, xyz: b64(xyz), nn: b64(nnIdx), nnSim: b64(nnSim) },
    points: out.map((p) => ({ g: groups.indexOf(p.group), k: p.kind, d: p.domain, l: p.label, t: p.t, m: p.meta, ...(p.dup ? { x: p.dup } : {}) })),
  };
  data.hash = createHash('sha1').update(data.vectors).digest('hex').slice(0, 10);
  const report = {
    source: name, db: dbPath, exportedAt: data.exportedAt, embeddedRows: all.length, uniqueAfterDedupe: uniq,
    exported: out.length, clean: opts.clean, rowsPerGroup: counts, uniqueVectorsPerGroup: perGroup,
    noiseRows: Object.entries(counts).filter(([g]) => g.startsWith('noise:')).reduce((s, [, n]) => s + n, 0),
    embeddingSpaces: collected.spaces, pcaDims: opts.dims, varianceRetained: data.varianceRetained, scale: +scale.toFixed(3),
    rules: {
      'noise:pattern-cross-domain-copy': 'qe_patterns name contains "(from <domain>)" — seeded cross-domain copies',
      'noise:pattern-fixture': 'pattern name looks like a test fixture (/tmp paths, addanumber, generate-tests sourceCode…, jwt/validation demo chains)',
      'noise:experience-empty-capture': 'captured_experiences task is just "bash:"/"edit:" (hook received no payload)',
      'noise:experience-synthetic-task': 'task string written by test runs (Generate tests for code (N chars), Analyze /tmp/nonexistent-*, …)',
      'noise:feedback-payload-only': 'ruflo feedback entry whose content is only {taskId,success,quality}',
    },
  };
  mkdirSync(opts.out, { recursive: true });
  writeFileSync(join(opts.out, `${name}.js`), `/* generated by export-learnings.mjs — local only, do not publish */\n(window.RVX_WS=window.RVX_WS||{})[${JSON.stringify(name)}]=${JSON.stringify(data)};\n`);
  writeFileSync(join(opts.out, `${name}.report.json`), JSON.stringify(report, null, 2) + '\n');
  return report;
}

function openRO(path) {
  if (!existsSync(path)) throw new Error(`database not found: ${path}`);
  return new DatabaseSync(path, { readOnly: true });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log('usage: export-learnings.mjs [--source aqe|ruflo|all] [--aqe-db p] [--ruflo-db p] [--out dir] [--max n] [--dims n] [--clean] [--include-code-index]'); return; }
  const jobs = opts.source === 'all' ? ['aqe', 'ruflo'] : [opts.source];
  for (const name of jobs) {
    const path = name === 'aqe' ? opts.aqeDb : opts.rufloDb;
    const db = openRO(path);
    try {
      const collected = name === 'aqe' ? collectAqe(db, opts) : collectRuflo(db);
      const r = writeDataset(name, collected, opts, path);
      console.log(`${name}: ${r.embeddedRows} embedded rows (${r.noiseRows} flagged noise) -> ${r.uniqueAfterDedupe} unique -> ${r.exported} exported, ` +
        `PCA ${r.pcaDims}-D keeps ${(r.varianceRetained * 100).toFixed(1)}% variance`);
      console.log('    rows  unique  group');
      for (const [g, n] of Object.entries(r.rowsPerGroup).sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(6)}  ${String(r.uniqueVectorsPerGroup[g] ?? '-').padStart(6)}  ${g}`);
    } finally { db.close(); }
  }
  console.log(`written to ${opts.out}`);
}

try { main(); } catch (e) { console.error(`export-learnings: ${e.message}`); process.exit(1); }
