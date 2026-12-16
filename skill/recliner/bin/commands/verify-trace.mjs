import fs from 'node:fs';
import path from 'node:path';
import { runPath, readJson, runDir } from '../../lib/store.mjs';
import { verifyTraceDocument } from '../../lib/trace-chain.mjs';
import { compareAnchor } from '../../lib/trace-anchor.mjs';

export const describe = 'verify-trace <runId|traces.json> [--require-complete] [--require-anchor]: verify the hash chain in a run or exported trace file';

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
  if (!result.ok) {
    const err = new Error(result.error || 'trace verification failed');
    err.result = result;
    throw err;
  }
  return result;
}
