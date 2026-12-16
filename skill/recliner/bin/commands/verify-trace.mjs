import fs from 'node:fs';
import path from 'node:path';
import { runPath, readJson, runDir, repoRoot } from '../../lib/store.mjs';
import { verifyTraceDocument, sha256 } from '../../lib/trace-chain.mjs';
import { compareAnchor, verifyAnchorSignature, anchorForRun } from '../../lib/trace-anchor.mjs';

export const describe = 'verify-trace <runId|traces.json> [--require-complete] [--require-anchor] [--require-signature] [--verify-artifacts]: verify the hash chain, anchor and artifact digests in a run or exported trace file';

export default async function ([target], flags) {
  if (!target) throw new Error('usage: verify-trace <runId|traces.json> [--require-complete]');
  let file;
  let runId = null;
  if (fs.existsSync(runDir(target))) {
    runId = target;
    file = runPath(target, 'traces.json');
  } else {
    file = path.resolve(target);
  }
  if (!fs.existsSync(file)) throw new Error(`trace not found: ${file}`);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!runId) runId = doc.run_id || doc.runId || null;
  const out = verifyTraceDocument(doc, { runId, requireComplete: flags['require-complete'] === true || flags['require-complete'] === 'true' });
  if (flags['require-complete'] && !out.complete) {
    out.ok = false;
    out.error = out.error || 'trace chain is intact but does not end in run:finished, run:stopped or run:failed';
  }
  // Exported evidence bundles carry their own trace-anchors.jsonl next to traces.json.
  // Prefer that self-contained registry; live runs fall back to runs/trace-anchors.jsonl.
  const siblingRegistry = path.join(path.dirname(file), 'trace-anchors.jsonl');
  const registry = !fs.existsSync(runDir(target)) && fs.existsSync(siblingRegistry) ? siblingRegistry : undefined;
  const anchor = runId ? compareAnchor(runId, out, registry) : null;
  const result = { file, runId, ...out, anchor: anchor ? { status: anchor.status, matched: anchor.matched, head: anchor.anchor?.head || null, chainRows: anchor.chain.rows } : null };
  if (flags['require-anchor'] && !anchor?.matched) {
    result.ok = false;
    result.error = `trace chain head is not anchored for ${runId}: ${anchor?.status || 'unavailable'}`;
  }

  // Signature gate: a signed anchor must verify; --require-signature fails closed on unsigned
  // or unverifiable anchors. Locate the row from the same registry compareAnchor used.
  const anchorRow = anchor?.anchor || (runId ? anchorForRun(runId, registry || undefined) : null);
  let signature = null;
  if (anchorRow) {
    signature = verifyAnchorSignature(anchorRow, {
      signingKey: flags['signing-key'] || process.env.RECLINER_ANCHOR_SIGNING_KEY || undefined,
    });
    result.signature = signature;
    if (signature.signed && signature.valid === false) {
      result.ok = false;
      result.error = `anchor signature verification failed: ${signature.error}`;
    }
    if (flags['require-signature'] && !(signature.signed && signature.valid === true)) {
      result.ok = false;
      result.error = `--require-signature: ${signature.signed ? `anchor signature could not be verified (${signature.error})` : 'anchor is unsigned'}`;
    }
  } else if (flags['require-signature']) {
    result.ok = false;
    result.error = `--require-signature: no anchor found for ${runId}`;
  }

  // Artifact digests recorded in run:finished must match the files next to the trace
  // (exported bundle) or inside the run folder. A present file with a wrong digest always
  // fails; a file that is simply absent is reported 'absent' and only fails when the caller
  // explicitly required it (--verify-artifacts requires plan.json, --require-video requires final.mp4).
  const finished = [...(doc.steps || [])].reverse().find((s) => s.name === 'run:finished');
  const artifacts = finished?.outputs?.artifacts || null;
  const dir = path.dirname(file);
  const digest = (p) => (p && fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null);
  const artifactCheck = (name, expected, candidates) => {
    if (!expected) return null;
    const found = candidates.find((p) => fs.existsSync(p));
    const got = digest(found);
    const status = !found ? 'absent' : got === expected ? 'matched' : 'mismatch';
    return { artifact: name, expected, got, status, matched: status === 'matched' ? true : status === 'mismatch' ? false : null };
  };
  const siblingPlan = path.join(dir, 'plan.json');
  const siblingVideo = path.join(dir, 'final.mp4');
  const verifyArtifacts = flags['verify-artifacts'] || flags['require-video'] || (artifacts && (
    (artifacts.planSha256 && fs.existsSync(siblingPlan)) || (artifacts.finalVideoSha256 && fs.existsSync(siblingVideo))));
  if (verifyArtifacts && artifacts) {
    const exportedVideo = finished?.outputs?.export?.video;
    const checks = [
      artifactCheck('plan.json', artifacts.planSha256, [siblingPlan, ...(runId ? [runPath(runId, 'plan.json')] : [])]),
      artifactCheck('final.mp4', artifacts.finalVideoSha256, [siblingVideo, ...(exportedVideo ? [path.join(repoRoot(), exportedVideo)] : [])]),
    ].filter(Boolean);
    result.artifacts = checks;
    const mismatched = checks.filter((c) => c.status === 'mismatch');
    if (mismatched.length) {
      result.ok = false;
      result.error = `artifact digest mismatch: ${mismatched.map((c) => `${c.artifact} expected ${c.expected} got ${c.got}`).join('; ')}`;
    }
    if (flags['verify-artifacts']) {
      const plan = checks.find((c) => c.artifact === 'plan.json');
      if (artifacts.planSha256 && plan?.status === 'absent') {
        result.ok = false;
        result.error = '--verify-artifacts: plan.json recorded in the trace is absent';
      } else if (!checks.length || !checks.some((c) => c.status === 'matched')) {
        result.ok = false;
        result.error = '--verify-artifacts: no recorded artifact could be checked against the evidence';
      }
    }
    if (flags['require-video']) {
      const video = checks.find((c) => c.artifact === 'final.mp4');
      if (artifacts.finalVideoSha256 && video?.status !== 'matched') {
        result.ok = false;
        result.error = `--require-video: final.mp4 is ${video?.status || 'unrecorded'} (expected ${artifacts.finalVideoSha256}, got ${video?.got || 'missing'})`;
      }
    }
  } else if (flags['verify-artifacts'] && !artifacts) {
    result.ok = false;
    result.error = '--verify-artifacts: trace records no artifact digests (run:finished.outputs.artifacts missing)';
    result.artifacts = [];
  }

  if (!result.ok) {
    const err = new Error(result.error || 'trace verification failed');
    err.result = result;
    throw err;
  }
  return result;
}
