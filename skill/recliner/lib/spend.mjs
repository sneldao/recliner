// Per-run spend controls. The cap is enforced before a paid job is submitted, not merely
// observed after it completes: reserveSpend() atomically adds a conservative reservation to
// spend.json under the run lock, and fal.mjs settles or releases it when the queue call ends.
// Parallel scene processes therefore share one budget instead of each checking a stale total.
import crypto from 'node:crypto';
import { readJson } from './store.mjs';
import { updateJson } from './lock.mjs';
import { loadEnv } from './env.mjs';

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function maxRunCost() {
  loadEnv();
  const v = parseFloat(process.env.RECLINER_MAX_RUN_COST ?? '15');
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function normalise(doc = {}) {
  const reservations = doc.reservations && typeof doc.reservations === 'object' ? doc.reservations : {};
  const reservedUsd = round(Object.values(reservations).reduce((a, r) => a + (Number(r?.amountUsd) || 0), 0));
  return {
    estimatedUsd: round(doc.estimatedUsd || 0),
    reservedUsd,
    calls: Number(doc.calls) || 0,
    capUsd: Number(doc.capUsd ?? maxRunCost()) || 0,
    byEndpoint: doc.byEndpoint && typeof doc.byEndpoint === 'object' ? doc.byEndpoint : {},
    reservations,
    outcomes: Array.isArray(doc.outcomes) ? doc.outcomes.slice(-100) : [],
    updatedAt: doc.updatedAt || null,
  };
}

export function spendState(runId) {
  return normalise(readJson(runId, 'spend.json', {}));
}

function mutateSpend(runId, mutate) {
  return updateJson(runId, 'spend.json', {}, (doc) => {
    const next = normalise(doc);
    mutate(next);
    next.capUsd = maxRunCost();
    next.reservedUsd = round(Object.values(next.reservations).reduce((a, r) => a + (Number(r?.amountUsd) || 0), 0));
    next.updatedAt = new Date().toISOString();
    return next;
  });
}

export function capHit(runId) {
  const s = spendState(runId);
  const cap = maxRunCost();
  return !!(cap && s.estimatedUsd + s.reservedUsd >= cap);
}

export function capMessage(runId) {
  const s = spendState(runId);
  const cap = maxRunCost() || s.capUsd;
  return `run cost cap reached: $${(s.estimatedUsd + s.reservedUsd).toFixed(2)} committed or reserved of $${cap.toFixed(2)} (RECLINER_MAX_RUN_COST)`;
}

function capError(runId, amountUsd) {
  const s = spendState(runId);
  const err = new Error(`${capMessage(runId)}; refusing estimated $${amountUsd.toFixed(2)} paid call before submission`);
  err.costCap = true;
  err.spend = s;
  return err;
}

// Atomically reserve `amountUsd` before queue submission. Throws err.costCap when the
// reservation would cross the cap. Amounts are conservative estimates; settlement replaces
// the reservation with the completed call's actual cost when fal reports one.
export function reserveSpend(runId, endpoint, amountUsd, detail = {}) {
  const amount = round(Math.max(0, Number(amountUsd) || 0));
  const cap = maxRunCost();
  // A zero cap disables the ceiling, not the ledger: reservations still make in-flight spend
  // visible to the account-floor check and leave an auditable outcome for every submit.
  let reservation = null;
  mutateSpend(runId, (doc) => {
    const committed = round(doc.estimatedUsd + Object.values(doc.reservations).reduce((a, r) => a + (Number(r?.amountUsd) || 0), 0));
    if (cap && committed + amount > cap + 1e-9) throw capError(runId, amount);
    const id = crypto.randomUUID();
    reservation = {
      id,
      endpoint,
      amountUsd: amount,
      status: 'reserved',
      createdAt: new Date().toISOString(),
      ...detail,
    };
    doc.reservations[id] = reservation;
  });
  return reservation;
}

export function releaseSpend(runId, id, reason = 'not submitted') {
  if (!id) return spendState(runId);
  return mutateSpend(runId, (doc) => {
    const r = doc.reservations[id];
    if (r) {
      doc.outcomes.push({ id, endpoint: r.endpoint, outcome: 'released', reason, amountUsd: 0, at: new Date().toISOString() });
      delete doc.reservations[id];
    }
  });
}

// Convert a reservation into committed spend. `outcome` records uncertainty honestly:
// a transport failure after a submit attempt is not proof that fal never received it.
export function settleSpend(runId, id, rec = {}, outcome = 'completed') {
  const amount = round(rec.cost ?? rec.costEstimated ?? 0);
  return mutateSpend(runId, (doc) => {
    const r = doc.reservations[id];
    const endpoint = rec.endpoint || r?.endpoint || 'unknown';
    const finalAmount = round(rec.cost ?? rec.costEstimated ?? r?.amountUsd ?? amount);
    if (r) delete doc.reservations[id];
    if (finalAmount > 0) {
      doc.estimatedUsd = round(doc.estimatedUsd + finalAmount);
      doc.byEndpoint[endpoint] = round((doc.byEndpoint[endpoint] || 0) + finalAmount);
    }
    doc.calls += 1;
    doc.outcomes.push({
      id,
      endpoint,
      outcome,
      amountUsd: finalAmount,
      costKnown: rec.cost != null,
      status: rec.status || null,
      requestId: rec.requestId || null,
      at: new Date().toISOString(),
    });
  });
}

// Backwards-compatible direct recorder for callers that did not reserve first. It is also the
// no-op completion path for records fal.run() already settled.
export function recordSpend(runId, rec = {}) {
  if (!runId || rec.spendRecorded) return spendState(runId);
  if (rec.reservationId) return settleSpend(runId, rec.reservationId, rec, rec.status === 'ok' ? 'completed' : rec.cancelled ? 'cancelled-after-submit' : 'failed-after-submit');
  const amount = round(rec.cost ?? rec.costEstimated);
  return mutateSpend(runId, (doc) => {
    if (amount > 0) {
      doc.estimatedUsd = round(doc.estimatedUsd + amount);
      doc.byEndpoint[rec.endpoint] = round((doc.byEndpoint[rec.endpoint] || 0) + amount);
    }
    doc.calls += 1;
    doc.outcomes.push({ endpoint: rec.endpoint, outcome: 'recorded-unreserved', amountUsd: amount, costKnown: rec.cost != null, status: rec.status || null, requestId: rec.requestId || null, at: new Date().toISOString() });
  });
}

// Paid work needs an affirmative budget scope, not just a spending cap. Interactive brief
// submission writes budget.json after the page tells the user that starting authorizes spend;
// headless runs can pass --authorize-spend or set RECLINER_AUTHORIZE_SPEND=1. A cap limits
// damage but is not by itself permission to spend. Mock mode bypasses this check before it is reached.
const truthy = (v) => v != null && !['', '0', 'false', 'no'].includes(String(v).trim().toLowerCase());

export function envSpendAuthorization() {
  return truthy(process.env.RECLINER_AUTHORIZE_SPEND);
}

export function spendAuthorized(runId) {
  loadEnv();
  const budget = readJson(runId, 'budget.json', null);
  if (budget?.authorized === true) return { authorized: true, source: budget.source || 'budget.json', capUsd: budget.capUsd ?? maxRunCost() };
  if (envSpendAuthorization()) {
    return { authorized: true, source: 'RECLINER_AUTHORIZE_SPEND', capUsd: maxRunCost() };
  }
  return { authorized: false, source: null, capUsd: maxRunCost() };
}

export function writeBudgetAuthorization(runId, { source, authorized = true, note = null } = {}) {
  return updateJson(runId, 'budget.json', {}, (doc) => ({
    ...doc,
    version: 1,
    authorized,
    source,
    note,
    capUsd: maxRunCost(),
    scope: 'paid fal generation for this run only',
    authorizedAt: new Date().toISOString(),
  }));
}
