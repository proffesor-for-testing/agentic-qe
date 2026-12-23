#!/usr/bin/env node
/**
 * Build a LOCAL copy of ruvnet's RuVector Explorer (MIT,
 * https://github.com/ruvnet/RuVector/tree/main/docs/explorer) that can show the
 * workspace datasets written by export-learnings.mjs.
 *
 * - Downloads the explorer at a pinned upstream commit (no floating "main").
 * - Applies anchored text patches. Every anchor must match exactly once, otherwise
 *   the build fails instead of silently producing a half-patched page.
 * - Adds two datasets, "Workspace · AQE learnings" and "Workspace · ruflo memory",
 *   loaded from ./data/aqe.js and ./data/ruflo.js. They are enabled only when present.
 * - The explorer stays a "how vector search works over my data" demo: it animates
 *   HNSW search over the exported vectors. It does not explain what the learnings
 *   are — that is map.html (the learnings map), which this script installs next to it.
 *
 * Usage:
 *   node scripts/learnings-explorer/patch-explorer.mjs [--out <dir>] [--ref <sha>] [--force]
 *   python3 -m http.server 8765 --bind 127.0.0.1 --directory .agentic-qe/learnings-explorer
 *   open http://127.0.0.1:8765/map.html?ws=aqe    learnings map (or ?ws=ruflo)
 *        http://127.0.0.1:8765/?ws=aqe            search demo over the same vectors
 *
 * The page loads ES modules and WASM, so it must be served over http (file:// will not work).
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync, copyFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);
const UPSTREAM_REF = 'f719881493f68e42a7cfca45159e089cba4ae0f5'; // 2026-11-24, last commit touching docs/explorer
const FILES = [
  'index.html', 'ruvector_wasm.js', 'ruvector_wasm_bg.wasm', 'favicon.svg',
  'capability-lab.css', 'capability-lab.js', 'capability-math.js',
  'experience.css', 'experience.js', 'experience-labs.js',
  'explorer-shell.css', 'explorer-shell.js',
];

function parseArgs(argv) {
  const a = { out: join(ROOT, '.agentic-qe/learnings-explorer'), ref: UPSTREAM_REF, force: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--out') a.out = resolve(argv[++i] ?? '');
    else if (k === '--ref') a.ref = argv[++i] ?? '';
    else if (k === '--force') a.force = true;
    else throw new Error(`unknown option ${k}`);
  }
  if (!/^[0-9a-f]{40}$/.test(a.ref)) throw new Error('--ref must be a full 40-char commit sha');
  return a;
}

// Injected into the explorer's module scope (function declarations hoist, so S's initialiser can call wsInitial()).
const WS_CODE = String.raw`
/* ---------- workspace datasets (patched in by agentic-qe scripts/learnings-explorer) ---------- */
const WS_SRC={'ws-aqe':'aqe','ws-ruflo':'ruflo'};
function wsData(ds){const k=WS_SRC[ds||S.ds];return k&&window.RVX_WS&&window.RVX_WS[k]||null}
// runs inside S's initialiser, before the consts above exist: touch only window/location here
function wsInitial(){try{const p=new URLSearchParams(location.search).get('ws');return(p==='aqe'||p==='ruflo')&&window.RVX_WS&&window.RVX_WS[p]?'ws-'+p:null}catch(e){return null}}
function wsHash(){const w=wsData();return w?'-'+w.hash:''}
function wsN(){const w=wsData();if(!w)return null;if(w.dims!==D){console.error('workspace dataset has',w.dims,'dims; explorer needs',D);return null}return Math.min(S.N,w.n)}
let WSV=null;
function wsVectors(w){if(WSV&&WSV.hash===w.hash)return WSV.f;const b=atob(w.vectors),u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);WSV={hash:w.hash,f:new Float32Array(u.buffer)};return WSV.f}
function wsLoad(){
  const w=wsData();if(!w||w.dims!==D||N>w.n)return false;
  const f=wsVectors(w);X.set(f.subarray(0,N*D));
  const sum=new Map();for(let i=0;i<N;i++){const g=w.points[i].g;let s=sum.get(g);if(!s){s={v:new Float32Array(D),n:0};sum.set(g,s)}for(let d=0;d<D;d++)s.v[d]+=X[i*D+d];s.n++}
  for(const s of sum.values()){for(let d=0;d<D;d++)s.v[d]/=s.n;centers.push(s.v)}
  for(let c=0;c<24;c++)centers.push(vec((R()*N)|0).slice());
  return true;
}
function wsInit(){
  for(const id in WS_SRC){const o=document.querySelector('#dsSel option[value="'+id+'"]'),w=wsData(id);if(!o)continue;o.disabled=!w;
    if(w){o.textContent+=' ('+w.n+')';DS[id].note='Search demo over real '+WS_SRC[id]+' vectors exported '+w.exportedAt.slice(0,10)+': '+w.n+' entries, MiniLM 384-D reduced to '+w.dims+'-D by PCA ('+(w.varianceRetained*100).toFixed(0)+'% variance kept). The views show how HNSW search walks these vectors, not what the entries say: open map.html?ws='+WS_SRC[id]+' for the learnings themselves. The learning loop overlay is the explorer\'s own simulation.'}}
  $('dsSel').value=S.ds;
}
`;

const PATCHES = [
  ['dataset options', '<option value="uniform">Uniform noise</option>',
    '<option value="uniform">Uniform noise</option>\n        <option value="ws-aqe" disabled>Workspace · AQE learnings</option>\n        <option value="ws-ruflo" disabled>Workspace · ruflo memory</option>'],
  ['data scripts', '<script type="module">',
    '<script src="./data/aqe.js"></script>\n<script src="./data/ruflo.js"></script>\n<script type="module">'],
  ['DS notes', "it is the honest worst case.',q:.35}",
    "it is the honest worst case.',q:.35},\n  'ws-aqe':{note:'AQE learnings: run export-learnings.mjs --source aqe first.',q:.3},\n  'ws-ruflo':{note:'ruflo memory: run export-learnings.mjs --source ruflo first.',q:.3}"],
  ['initial dataset', "ds:'clusters',ef:128", "ds:wsInitial()||'clusters',ef:128"],
  ['workspace code', '/* ---------- example datasets ---------- */', WS_CODE + '\n/* ---------- example datasets ---------- */'],
  ['point count', 'R=rng(S.seed*7919+S.N);N=S.N;X=new Float32Array(N*D);', 'R=rng(S.seed*7919+S.N);N=wsN()??S.N;X=new Float32Array(N*D);'],
  ['data branch', "  if(S.ds==='clusters'){const NC=", "  if(wsLoad()){}\n  else if(S.ds==='clusters'){const NC="],
  ['index cache key', 'function dsKey(){return`v1.${S.ds}.', 'function dsKey(){return`v1.${S.ds}${wsHash()}.'],
  ['panel init', "\n$('dsNote').textContent=DS[S.ds].note;", "\nwsInit();\n$('dsNote').textContent=DS[S.ds].note;"],
];

function applyPatches(html) {
  for (const [name, anchor, repl] of PATCHES) {
    const n = html.split(anchor).length - 1;
    if (n !== 1) throw new Error(`patch "${name}": anchor found ${n} times (expected 1) — upstream changed, update the patch or pin --ref`);
    html = html.replace(anchor, () => repl);
  }
  return html;
}

async function fetchFile(ref, name) {
  const url = `https://raw.githubusercontent.com/ruvnet/RuVector/${ref}/docs/explorer/${name}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  mkdirSync(join(a.out, 'data'), { recursive: true });
  const manifestPath = join(a.out, 'upstream.json');
  const prev = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  const manifest = { upstream: 'https://github.com/ruvnet/RuVector/tree/' + a.ref + '/docs/explorer', license: 'MIT', ref: a.ref, builtAt: new Date().toISOString(), files: {} };
  for (const f of FILES) {
    const cached = join(a.out, '.upstream', f);
    let buf;
    if (!a.force && prev?.ref === a.ref && existsSync(cached)) buf = readFileSync(cached);
    else { buf = await fetchFile(a.ref, f); mkdirSync(join(a.out, '.upstream'), { recursive: true }); writeFileSync(cached, buf); }
    manifest.files[f] = createHash('sha256').update(buf).digest('hex');
    writeFileSync(join(a.out, f), f === 'index.html' ? applyPatches(buf.toString('utf8')) : buf);
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  copyFileSync(join(ROOT, 'scripts/learnings-explorer/map.html'), join(a.out, 'map.html'));
  const have = ['aqe', 'ruflo'].filter((s) => existsSync(join(a.out, 'data', s + '.js')));
  console.log(`explorer @ ${a.ref.slice(0, 7)} patched (${PATCHES.length} patches) -> ${a.out}`);
  console.log(`datasets present: ${have.length ? have.join(', ') : 'none — run export-learnings.mjs'}`);
  console.log(`serve: python3 -m http.server 8765 --bind 127.0.0.1 --directory ${a.out}`);
  console.log('open:  http://127.0.0.1:8765/map.html?ws=aqe   learnings map (or ?ws=ruflo)');
  console.log('       http://127.0.0.1:8765/?ws=aqe           search demo over the same vectors');
}

main().catch((e) => { console.error(`patch-explorer: ${e.message}`); process.exit(1); });
