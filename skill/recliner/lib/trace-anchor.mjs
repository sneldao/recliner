// Terminal trace anchoring. traces.json is mutable evidence inside a run folder; this small
// append-only registry outside the run folder records the terminal chain head for each run.
// It is not a security boundary (anyone with filesystem write access can rewrite both), but it
// separates the canonical head from the artifact copy so accidental edits, stale exports and
// partial copies are detectable without trusting the copied trace alone.
import fs from 'node:fs';
import path from 'node:path';
import { runsDir, readJson } from './store.mjs';
import { withLock } from './lock.mjs';
import { canonical, sha256, verifyTraceDocument } from './trace-chain.mjs';

export const anchorFile = () => path.join(runsDir(), 'trace-anchors.jsonl');
const anchorGenesis = () => sha256('recliner-trace-anchor:v1');

export function readAnchors(file = anchorFile()) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line, i) => {
    try { return JSON.parse(line); } catch { return { malformed: true, line: i + 1, raw: line }; }
  });
}

export function verifyAnchorChain(file = anchorFile()) {
  const rows = readAnchors(file);
  let expect = anchorGenesis();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.malformed) return { ok: false, error: `anchor line ${i + 1} is not JSON`, rows: rows.length };
    if (row.prev !== expect) return { ok: false, error: `anchor line ${i + 1}: prev does not match the anchor chain`, rows: rows.length };
    const body = { ...row };
    delete body.prev;
    delete body.hash;
    const got = sha256(row.prev + canonical(body));
    if (got !== row.hash) return { ok: false, error: `anchor line ${i + 1}: content changed after it was written`, rows: rows.length };
    expect = row.hash;
  }
  return { ok: true, rows: rows.length, head: rows.length ? expect : null, error: null };
}

export function anchorForRun(runId, file = anchorFile()) {
  const rows = readAnchors(file).filter((r) => r.runId === runId && !r.malformed);
  return rows.length ? rows[rows.length - 1] : null;
}

// Anchor a completed terminal trace. Idempotent for the same run/head. Throws if the trace
// itself does not verify or is incomplete: never anchor evidence we cannot stand behind.
export function anchorTerminalTrace(runId, { file = anchorFile(), traces = null } = {}) {
  const doc = traces || readJson(runId, 'traces.json', null);
  const verification = verifyTraceDocument(doc, { runId, requireComplete: true });
  if (!verification.ok) throw new Error(`cannot anchor unverifiable trace for ${runId}: ${verification.error}`);
  const steps = doc.steps || [];
  const terminal = steps[steps.length - 1]?.name || null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => {
    const existing = anchorForRun(runId, file);
    if (existing?.head === verification.head) return { ...existing, alreadyAnchored: true };
    const rows = readAnchors(file);
    const previous = rows.filter((r) => !r.malformed).at(-1);
    const body = {
      version: 1,
      runId,
      head: verification.head,
      terminal,
      events: verification.events,
      at: new Date().toISOString(),
    };
    const prev = previous?.hash || anchorGenesis();
    const row = { ...body, prev, hash: sha256(prev + canonical(body)) };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    return { ...row, alreadyAnchored: false };
  });
}

export function compareAnchor(runId, traceVerification, file = anchorFile()) {
  const chain = verifyAnchorChain(file);
  const anchor = anchorForRun(runId, file);
  if (!chain.ok) return { status: 'anchor-chain-invalid', matched: false, anchor, chain };
  if (!anchor) return { status: 'missing', matched: false, anchor: null, chain };
  return {
    status: anchor.head === traceVerification.head ? 'matched' : 'mismatch',
    matched: anchor.head === traceVerification.head,
    anchor,
    chain,
  };
}
