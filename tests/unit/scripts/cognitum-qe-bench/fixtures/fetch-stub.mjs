// fetch-stub.mjs — preloaded with `node --import` into the real run-bench.mjs CLI
// (#1525). Replaces globalThis.fetch with a deterministic Cognitum stub, so the
// CLI runs end to end with no network and no spend. It never forwards a request.
//
// BENCH_FETCH_STUB  JSON { low: Step[], high: Step[] }; each tier's steps are used
//                   in order and the last one repeats.
//                   Step = { price: number | "missing" | "fail" | "die" | "hang", confidence?: number }
//                   "die" kills the process (exit 9) while the request is in flight.
//                   "hang" never answers and ignores the abort signal (#1608), so
//                   only the client's own deadline can end the call.
// BENCH_FETCH_LOG   file that receives one JSON line per answered request
//                   ({ requestId, tier, price }). Keys are never logged.
// BENCH_FETCH_BREAK_LEDGER  optional path made read-only on the first request, to
//                   simulate a spend-ledger append failure mid-run.
import { appendFileSync, chmodSync } from 'node:fs';
import prSeverity from '../../../../../scripts/cognitum-qe-bench/corpus/pr-severity.mjs';

const plan = JSON.parse(process.env.BENCH_FETCH_STUB || '{}');
const used = { low: 0, high: 0 };
let seq = 0;

globalThis.fetch = async (url, init) => {
  if (!String(url).endsWith('/v1/chat/completions')) throw new Error(`fetch-stub: unexpected URL ${url}`);
  if (process.env.BENCH_FETCH_BREAK_LEDGER && seq === 0) chmodSync(process.env.BENCH_FETCH_BREAK_LEDGER, 0o444);
  const body = JSON.parse(init.body);
  const tier = String(body.model).replace(/^cognitum-/, '');
  const steps = plan[tier] || [{ price: 0.001 }];
  const step = steps[Math.min(used[tier] = (used[tier] ?? 0) + 1, steps.length) - 1];
  const requestId = `stub-${tier}-${++seq}`;
  const log = (price) => { if (process.env.BENCH_FETCH_LOG) appendFileSync(process.env.BENCH_FETCH_LOG, JSON.stringify({ requestId, tier, price }) + '\n'); };
  if (step.price === 'die') process.exit(9);
  if (step.price === 'hang') { log('hang'); return new Promise(() => {}); }
  if (step.price === 'fail') { log(null); return new Response('stub outage', { status: 503 }); }
  const user = body.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  const sample = prSeverity.samples.find((s) => user.includes(s.task));
  const text = `SEVERITY: ${sample ? sample.gold : 'minor'}\nCONFIDENCE: ${step.confidence ?? 0.9}`;
  const receipt = { resolved_model: `stub-${tier}`, resolved_tier: tier, request_id: requestId };
  if (step.price !== 'missing') receipt.price_usd = step.price;
  log(step.price === 'missing' ? null : step.price);
  return new Response(JSON.stringify({ id: requestId, choices: [{ message: { content: text } }], usage: { prompt_tokens: 50, completion_tokens: 10 }, x_cognitum: receipt }), { status: 200, headers: { 'content-type': 'application/json' } });
};
