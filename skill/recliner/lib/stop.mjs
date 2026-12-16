// Kill switch. One action — `recliner stop <runId>`, POST /api/runs/<id>/stop, or the Stop button
// in the run inspector — drops runs/<runId>/STOP. Long-running commands check for it:
//   - jobs not yet started are skipped as cancelled, never submitted
//   - fal queue jobs in flight are cancelled through their cancel_url (fal stops billing queued jobs)
//   - the deterministic runner checks it at step boundaries and terminalizes cancellation evidence
// The STOP file is the single source of truth; it is never removed by the pipeline.
import fs from 'node:fs';
import { runPath, readJson, writeJson } from './store.mjs';
import { appendTraceLocked } from './lock.mjs';
import { anchorTerminalTrace } from './trace-anchor.mjs';

export const stopFile = (runId) => runPath(runId, 'STOP');
export const isStopped = (runId) => fs.existsSync(stopFile(runId));

// True once, throwing a cancellable error shape commands can recognise.
export function assertRunning(runId) {
  if (isStopped(runId)) {
    const err = new Error('run cancelled by kill switch');
    err.cancelled = true;
    throw err;
  }
}

// Mark the run stopped: STOP file, a cancelled state, and one trace step. Idempotent.
export function markStopped(runId, { source = 'cli' } = {}) {
  fs.mkdirSync(runPath(runId), { recursive: true });
  const existed = fs.existsSync(stopFile(runId));
  if (!existed) fs.writeFileSync(stopFile(runId), JSON.stringify({ at: new Date().toISOString(), source }));
  const state = readJson(runId, 'state.json');
  if (state && state.status !== 'done') {
    state.status = 'cancelled';
    state.updatedAt = new Date().toISOString();
    for (const s of state.stages || []) {
      if (['running', 'retrying', 'pending'].includes(s.status)) { s.status = 'skipped'; s.note = 'cancelled by kill switch'; s.finishedAt = s.finishedAt || state.updatedAt; }
    }
    writeJson(runId, 'state.json', state);
  }
  // During an active deterministic production run, do not write the terminal event yet:
  // cancellation evidence from in-flight work may still need to be appended first. The runner
  // terminalizes once at the actual end. Outside a runner (pre-production or a manual stop),
  // markStopped is itself the terminal evidence path.
  const runnerActive = readJson(runId, 'runner.json', null)?.status === 'running';
  if (!existed && !runnerActive) try {
    appendTraceLocked(runId, {
      name: 'run:stopped', stage: null,
      inputs: { source },
      outputs: { status: 'cancelled', note: 'kill switch engaged; queued fal jobs are cancelled and pending work is skipped' },
    });
  } catch {}
  let anchor = null;
  let anchorError = null;
  try { anchor = anchorTerminalTrace(runId); } catch (err) { anchorError = err.message; }
  return { runId, stopped: true, at: new Date().toISOString(), anchor, anchorError };
}
