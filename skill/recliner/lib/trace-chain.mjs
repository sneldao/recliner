// Hash-chained audit steps for traces.json. The chain is evidence, not access control:
// anyone who can rewrite the file can recompute it, but accidental edits, dropped steps,
// reordering and partial copies are cheap for a judge to detect with `recliner verify-trace`.
import crypto from 'node:crypto';
import fs from 'node:fs';

export const GENESIS_PREFIX = 'recliner-trace:';
const ZERO = '0'.repeat(64);

export function sha256(data) {
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    return crypto.createHash('sha256').update(data).digest('hex');
  }
  return crypto.createHash('sha256').update(String(data), 'utf8').digest('hex');
}

// Deterministic JSON: object keys sorted recursively, arrays kept in order, undefined object
// values omitted exactly as JSON.stringify would omit them.
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v) ?? 'null').join(',')}]`;
  return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export const genesis = (runId) => sha256(`${GENESIS_PREFIX}${runId}`);

function bodyForHash(step) {
  const body = { ...step };
  delete body.prev;
  delete body.hash;
  return body;
}

export function sealStep(runId, step, previous) {
  const prev = previous?.hash || (previous ? previous.prev || ZERO : genesis(runId));
  const body = bodyForHash(step);
  const hash = sha256(prev + canonical(body));
  return { ...step, prev, hash };
}

export function verifyTraceDocument(doc, { runId = null, requireComplete = false } = {}) {
  const steps = Array.isArray(doc?.steps) ? doc.steps : [];
  const id = runId || doc?.run_id || doc?.runId || steps[0]?.runId || steps[0]?.run || '';
  if (!steps.length) return { ok: false, events: 0, error: 'trace has no steps', complete: false, head: null };
  let expect = genesis(id);
  let legacy = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step.prev || !step.hash) {
      legacy++;
      if (i === 0) expect = genesis(id);
      continue;
    }
    if (legacy) return { ok: false, events: steps.length, error: `step ${i + 1} is chained after ${legacy} unsealed legacy step(s); mixed chains are not verifiable`, complete: false, head: null };
    if (step.prev !== expect) {
      return { ok: false, events: steps.length, error: `step ${i + 1} (${step.id || 'no id'}): prev does not match the previous step; the trace was edited, reordered or truncated`, complete: false, head: null };
    }
    const got = sha256(step.prev + canonical(bodyForHash(step)));
    if (got !== step.hash) {
      return { ok: false, events: steps.length, error: `step ${i + 1} (${step.id || 'no id'}): content changed after it was written`, complete: false, head: null };
    }
    expect = step.hash;
  }
  if (legacy) return { ok: false, events: steps.length, legacy, error: `${legacy} legacy step(s) have no hash chain`, complete: false, head: null };
  const last = steps[steps.length - 1];
  const complete = ['run:finished', 'run:stopped', 'run:failed'].includes(last?.name);
  if (requireComplete && !complete) return { ok: false, events: steps.length, error: 'chain is intact but the trace has no terminal run:finished/run:stopped/run:failed step', complete, head: expect };
  return { ok: true, events: steps.length, complete, head: expect, error: null };
}

export function verifyTraceFile(file, opts = {}) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    return { ok: false, events: 0, error: `${file}: ${err.message}`, complete: false, head: null };
  }
  return { file, ...verifyTraceDocument(doc, opts) };
}
