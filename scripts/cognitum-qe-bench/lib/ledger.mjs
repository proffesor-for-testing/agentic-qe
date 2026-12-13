// ledger.mjs — the run-scoped spend ledger (#1525). Every model call the bench
// makes (candidate, P3 escalation, model-backed grader) is ADMITTED here before
// it is dispatched and RECORDED here once it returns. No env, argv or file I/O:
// the CLI passes a sink that appends each entry to `<run>.ledger.jsonl`.
//
// Cost is never invented. A call is `priced` only when its receipt carries a
// finite price (an explicit billed zero counts). A successful response without a
// price is `missing`; a failed response without one is `failed`; a price that
// is not a finite, non-negative number (negative, NaN, Infinity) is `invalid`.
// A call cut off by the client deadline (#1608) is `timeout`: the request may
// have reached the provider and been billed, so its price is unknown.
// All four keep `priceUsd: null` and count as unpriced: the known subtotal stays visible, the
// total does not exist.
//
// Admission, when enforcement is on and the cap is finite, refuses a call when:
//   allowance_unknown  an earlier call is unpriced, so the remaining allowance
//                      cannot be determined
//   cap_reached        known spend is already at or over the cap
//   cap_would_exceed   known spend + the caller's worst-case estimate is over it
// The first refusal stops all further dispatch. A cap of 0 means "spend
// nothing": every call is refused (cap_reached) before dispatch.
//
// Each admitted call is written TWICE: a `dispatch` entry before the request
// leaves (role, tier, the estimate), then a `call` entry (with `dispatchSeq`)
// when it returns or throws. A process that dies mid-request leaves a dispatch
// entry with no call entry: a request that may have been billed. A single call can still overrun
// a post-response cap (its price is only known afterwards); the overrun is
// reported, and the key's server-side subscription cap is the hard ceiling.

export const RECEIPT = Object.freeze({ priced: 'priced', missing: 'missing', failed: 'failed', invalid: 'invalid', timeout: 'timeout' });
export const STOP = Object.freeze({ allowanceUnknown: 'allowance_unknown', capReached: 'cap_reached', wouldExceed: 'cap_would_exceed' });

const r6 = (x) => (x == null ? null : Math.round(x * 1e6) / 1e6);
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** Classify a completion result's receipt. */
export function receiptOf(res) {
  if (res?.timedOut) return { receipt: RECEIPT.timeout, priceUsd: null };
  const raw = res?.priceUsd;
  if (raw != null && res?.costSource !== 'missing') {
    // A negative price would lower known spend and widen the allowance: never trust it.
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return { receipt: RECEIPT.priced, priceUsd: raw };
    return { receipt: RECEIPT.invalid, priceUsd: null };
  }
  return { receipt: res?.ok ? RECEIPT.missing : RECEIPT.failed, priceUsd: null };
}

/**
 * Reconcile the ledger with the calls the rows carry. A mismatch means a call
 * was billed outside a row (or a row claims a call the ledger never admitted).
 */
export function reconcile({ ledgerCalls, ledgerKnownUsd, rowCalls, rowsKnownUsd }) {
  const ok = ledgerCalls === rowCalls && Math.abs((ledgerKnownUsd ?? 0) - (rowsKnownUsd ?? 0)) < 1e-9;
  return { ok, ledgerCalls, rowCalls, ledgerKnownUsd: r6(ledgerKnownUsd), rowsKnownUsd: r6(rowsKnownUsd) };
}

/**
 * @param {{ cap?: number, enforce?: boolean, runId?: string|null,
 *   estimateCallUsd?: (call: { tier: string, messages: object[], maxTokens?: number, role: string }) => number|null,
 *   onEntry?: (entry: object) => void }} opts
 */
export function createLedger({ cap = Infinity, enforce = true, runId = null, estimateCallUsd = null, onEntry = null } = {}) {
  const entries = [];
  let knownUsd = 0, unpricedCalls = 0, timedOutCalls = 0, calls = 0, refused = 0, dispatched = 0, stop = null;
  const capped = enforce && Number.isFinite(cap);

  function push(entry) {
    const e = { seq: entries.length + 1, runId, ...entry };
    entries.push(e);
    if (onEntry) onEntry(e);
    return e;
  }

  /** @returns {{ ok: true, estimateUsd: number|null } | { ok: false, reason: string, detail: string }} */
  function admit(call) {
    const estimateUsd = !stop && estimateCallUsd ? num(estimateCallUsd(call)) : null;
    if (!stop && capped) {
      let reason = null, detail = '';
      if (unpricedCalls > 0) { reason = STOP.allowanceUnknown; detail = `${unpricedCalls} earlier call(s) unpriced; remaining allowance under the $${cap} cap is unknown`; }
      else if (knownUsd >= cap) { reason = STOP.capReached; detail = `known spend $${r6(knownUsd)} reached the $${cap} cap`; }
      else if (estimateUsd != null && knownUsd + estimateUsd > cap) { reason = STOP.wouldExceed; detail = `known $${r6(knownUsd)} + worst-case $${r6(estimateUsd)} for this call exceeds the $${cap} cap`; }
      if (reason) stop = { reason, detail, estimateUsd: reason === STOP.wouldExceed ? estimateUsd : null };
    }
    if (!stop) return { ok: true, estimateUsd };
    refused += 1;
    push({ kind: 'refused', ...where(call), reason: stop.reason, detail: stop.detail, estimateUsd: r6(stop.estimateUsd), knownUsd: r6(knownUsd) });
    return { ok: false, reason: stop.reason, detail: stop.detail };
  }

  /** Record a returned call; returns the public call record for the row. */
  function record(call, res, dispatchSeq = null) {
    const { receipt, priceUsd } = receiptOf(res);
    calls += 1;
    if (priceUsd == null) unpricedCalls += 1; else knownUsd += priceUsd;
    if (receipt === RECEIPT.timeout) timedOutCalls += 1;
    const pub = {
      role: call.role, tier: call.tier, ok: !!res?.ok, model: res?.resolvedModel ?? null, requestId: res?.requestId ?? null,
      promptTokens: num(res?.promptTokens), completionTokens: num(res?.completionTokens), priceUsd, receipt,
    };
    push({ kind: 'call', ...where(call), dispatchSeq, ...pub, knownUsd: r6(knownUsd), unpricedCalls, overrun: capped && knownUsd > cap });
    return pub;
  }

  /** Admit, dispatch and record one call. A refused call is never dispatched. */
  async function dispatch(call, fn) {
    const gate = admit(call);
    if (!gate.ok) return { res: { ok: false, refused: true, budgetStop: gate.reason, error: `budget stop: ${gate.reason}`, tier: call.tier }, pub: null };
    // Written BEFORE the request leaves, so a crash mid-request still leaves a trace.
    dispatched += 1;
    const d = push({ kind: 'dispatch', ...where(call), estimateUsd: r6(gate.estimateUsd), knownUsd: r6(knownUsd) });
    let res;
    try { res = await fn(); } catch (e) { res = { ok: false, error: String(e?.message || e) }; }
    return { res, pub: record(call, res, d.seq) };
  }

  function summary() {
    const complete = unpricedCalls === 0;
    return {
      runId, cap: Number.isFinite(cap) ? cap : null, enforced: capped,
      dispatched, calls, inFlight: dispatched - calls, refused, knownUsd: r6(knownUsd), unpricedCalls, timedOutCalls, complete, totalUsd: complete ? r6(knownUsd) : null,
      overrunUsd: capped ? r6(Math.max(0, knownUsd - cap)) : null,
      stopReason: stop?.reason ?? null, stopDetail: stop?.detail ?? null,
    };
  }

  /** Append the closing entry (summary + reconciliation) and return the spend block. */
  function close(reconciled) {
    const s = summary();
    push({ kind: 'close', ...s, reconciled });
    return { ...s, reconciled, entries: entries.slice() };
  }

  return { admit, record, dispatch, summary, close, get stopped() { return stop != null; }, get stopReason() { return stop?.reason ?? null; } };
}

function where(call) {
  return { task: call.task ?? null, policy: call.policy ?? null, sampleId: call.sampleId ?? null, role: call.role, tier: call.tier };
}
