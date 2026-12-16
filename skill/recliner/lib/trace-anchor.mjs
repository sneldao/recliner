// Terminal trace anchoring. traces.json is mutable evidence inside a run folder; this small
// append-only registry outside the run folder records the terminal chain head for each run.
// It is not a security boundary (anyone with filesystem write access can rewrite both), but it
// separates the canonical head from the artifact copy so accidental edits, stale exports and
// partial copies are detectable without trusting the copied trace alone.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { runsDir, readJson } from './store.mjs';
import { withLock } from './lock.mjs';
import { canonical, sha256, verifyTraceDocument } from './trace-chain.mjs';
import { checkFetchUrl } from './scanner.mjs';

export const anchorFile = () => path.join(runsDir(), 'trace-anchors.jsonl');
const anchorGenesis = () => sha256('recliner-trace-anchor:v1');

function gitHead() {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch {
    return null;
  }
}

// Body fields that carry a signature — excluded when re-deriving the signed payload.
const SIGN_FIELDS = ['signatureAlg', 'signature', 'publicKeyPem', 'keyFingerprint'];

function signedBody(row) {
  const body = { ...row };
  delete body.prev;
  delete body.hash;
  delete body.alreadyAnchored; // response-only field, never persisted or signed
  for (const k of SIGN_FIELDS) delete body[k];
  return body;
}

// Sign the canonical anchor body. PEM Ed25519 keys sign with node:crypto; anything else is a
// shared HMAC-SHA256 secret. Either way the signature fields are part of the hashed row, so a
// signature can never be stripped without breaking the anchor chain.
function signBody(body, key) {
  const payload = Buffer.from(canonical(body), 'utf8');
  if (String(key).includes('-----BEGIN')) {
    const privateKey = crypto.createPrivateKey(String(key));
    const publicKeyPem = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
    return {
      signatureAlg: 'ed25519',
      signature: crypto.sign(null, payload, privateKey).toString('base64'),
      publicKeyPem,
      keyFingerprint: sha256(publicKeyPem).slice(0, 16),
    };
  }
  return {
    signatureAlg: 'hmac-sha256',
    signature: crypto.createHmac('sha256', String(key)).update(payload).digest('hex'),
    keyFingerprint: sha256(String(key)).slice(0, 16),
  };
}

// Verify an anchor row's signature. Ed25519 verifies against publicKeyPem (arg or embedded);
// HMAC needs the signing secret (arg or RECLINER_ANCHOR_SIGNING_KEY). Returns valid:null when
// the signature cannot be checked at all (no key material available).
export function verifyAnchorSignature(anchor, { signingKey, publicKeyPem } = {}) {
  if (!anchor || anchor.malformed) return { signed: false, valid: null, alg: null, keyFingerprint: null, error: 'no anchor row' };
  if (!anchor.signature) return { signed: false, valid: null, alg: null, keyFingerprint: null, error: 'anchor is unsigned' };
  const alg = anchor.signatureAlg;
  const payload = Buffer.from(canonical(signedBody(anchor)), 'utf8');
  try {
    if (alg === 'ed25519') {
      const pem = publicKeyPem || anchor.publicKeyPem;
      if (!pem) return { signed: true, valid: null, alg, keyFingerprint: anchor.keyFingerprint || null, error: 'no public key available' };
      const valid = crypto.verify(null, payload, crypto.createPublicKey(pem), Buffer.from(anchor.signature, 'base64'));
      return { signed: true, valid, alg, keyFingerprint: anchor.keyFingerprint || null, error: valid ? null : 'signature does not match the anchor body' };
    }
    if (alg === 'hmac-sha256') {
      const key = signingKey || process.env.RECLINER_ANCHOR_SIGNING_KEY;
      if (!key) return { signed: true, valid: null, alg, keyFingerprint: anchor.keyFingerprint || null, error: 'HMAC anchor but no signing key available to verify' };
      const expect = crypto.createHmac('sha256', String(key)).update(payload).digest('hex');
      const valid = crypto.timingSafeEqual(Buffer.from(expect, 'hex'), Buffer.from(anchor.signature, 'hex'));
      return { signed: true, valid, alg, keyFingerprint: anchor.keyFingerprint || null, error: valid ? null : 'HMAC signature does not match the anchor body' };
    }
    return { signed: true, valid: null, alg: alg || null, keyFingerprint: anchor.keyFingerprint || null, error: `unknown signatureAlg ${alg}` };
  } catch (err) {
    return { signed: true, valid: false, alg, keyFingerprint: anchor.keyFingerprint || null, error: err.message };
  }
}

// Optional external publication: POST the signed anchor to an operator-specified webhook so the
// evidence head is also anchored outside this filesystem. Fails soft (returns error, never throws).
export async function publishAnchorExternal(anchor, webhookUrl, { timeoutMs = 5000 } = {}) {
  try {
    const verdict = checkFetchUrl(webhookUrl, { allowLocal: true });
    if (!verdict.allowed) return { published: false, url: webhookUrl, status: null, receipt: null, error: `webhook URL refused: ${verdict.reason}` };
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(anchor),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = (await res.text()).slice(0, 2000);
    return { published: res.ok, url: webhookUrl, status: res.status, receipt: { status: res.status, ok: res.ok, body: text, receivedAt: new Date().toISOString() }, error: res.ok ? null : `webhook ${res.status}` };
  } catch (err) {
    return { published: false, url: webhookUrl, status: null, receipt: null, error: err.message };
  }
}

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
export function anchorTerminalTrace(runId, { file = anchorFile(), traces = null, signingKey = null } = {}) {
  const doc = traces || readJson(runId, 'traces.json', null);
  const verification = verifyTraceDocument(doc, { runId, requireComplete: true });
  if (!verification.ok) throw new Error(`cannot anchor unverifiable trace for ${runId}: ${verification.error}`);
  const steps = doc.steps || [];
  const terminal = steps[steps.length - 1]?.name || null;
  // Bind the exported artifact digests recorded by run:finished into the anchor body so a swapped
  // final.mp4 or edited plan.json after export produces a verifiable mismatch.
  const artifacts = [...steps].reverse().find((s) => s.name === 'run:finished')?.outputs?.artifacts || null;
  const key = signingKey || process.env.RECLINER_ANCHOR_SIGNING_KEY || null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = withLock(file, () => {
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
      gitHead: gitHead(),
      artifacts,
    };
    const sig = key ? signBody(body, key) : {};
    const bodyWithSig = { ...body, ...sig };
    const prev = previous?.hash || anchorGenesis();
    const anchored = { ...bodyWithSig, prev, hash: sha256(prev + canonical(bodyWithSig)) };
    fs.appendFileSync(file, `${JSON.stringify(anchored)}\n`);
    return { ...anchored, alreadyAnchored: false };
  });
  return row;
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
