// Persisted deterministic runner control plane. The runner, not the agent host, owns step
// order, cancellation checkpoints, recovery after interruption and terminal run status.
// Model/worker output can influence artifacts inside a step; it cannot choose which step runs next.
import { readJson, writeJson, setStage } from './store.mjs';
import { appendTraceLocked } from './lock.mjs';
import { isStopped, markStopped } from './stop.mjs';

const now = () => new Date().toISOString();

function baseJournal(runId, name) {
  return {
    version: 1,
    name,
    runId,
    pid: process.pid,
    status: 'running',
    startedAt: now(),
    updatedAt: now(),
    currentStep: null,
    steps: {},
    events: [],
  };
}

export class Runner {
  constructor(runId, name = 'runner') {
    this.runId = runId;
    this.name = name;
    const existing = readJson(runId, 'runner.json', null);
    this.journal = existing?.version === 1 ? existing : baseJournal(runId, name);
    if (existing?.status === 'running' && existing.pid !== process.pid) {
      for (const step of Object.values(this.journal.steps || {})) {
        if (step.status === 'running') { step.status = 'interrupted'; step.finishedAt = now(); step.note = 'runner process disappeared before completion'; }
      }
      this.journal.events.push({ at: now(), type: 'runner:recovered', fromPid: existing.pid, note: 'stale running journal recovered; artifact checks decide what must rerun' });
      this.journal.steps = this.journal.steps || {};
    }
    this.journal.name = name;
    this.journal.pid = process.pid;
    this.journal.status = 'running';
    this.journal.updatedAt = now();
    this.write();
  }

  write(patch = {}) {
    Object.assign(this.journal, patch, { updatedAt: now() });
    writeJson(this.runId, 'runner.json', this.journal);
    return this.journal;
  }

  checkpoint(action = 'operation') {
    if (isStopped(this.runId)) {
      const err = new Error(`${action} blocked by kill switch`);
      err.cancelled = true;
      throw err;
    }
  }

  stepDone(id) {
    return this.journal.steps?.[id]?.status === 'done';
  }

  async step(id, stage, fn, { note = '', completeStage = false, skipIfDone = true } = {}) {
    this.checkpoint(`${id} start`);
    if (skipIfDone && this.stepDone(id)) {
      this.journal.events.push({ at: now(), type: 'step:skipped-already-done', step: id });
      this.write();
      return { skipped: true, alreadyDone: true };
    }
    const startedAt = now();
    this.journal.steps[id] = { id, stage, status: 'running', startedAt, finishedAt: null, note };
    this.write({ currentStep: id });
    if (stage) {
      const state = setStage(this.runId, stage, 'running', note);
      appendTraceLocked(this.runId, {
        name: 'runner:step-start', stage,
        inputs: { runner: this.name, step: id },
        outputs: { pid: process.pid, stateStatus: state.status },
      });
    }
    try {
      this.checkpoint(id);
      const value = await fn();
      this.checkpoint(`${id} finish`);
      this.journal.steps[id] = { ...this.journal.steps[id], status: 'done', finishedAt: now(), note };
      this.write({ currentStep: null });
      if (stage && completeStage) setStage(this.runId, stage, 'done', note);
      appendTraceLocked(this.runId, {
        name: 'runner:step-done', stage,
        inputs: { runner: this.name, step: id },
        outputs: { ok: true, note },
      });
      return { skipped: false, value };
    } catch (err) {
      const cancelled = !!err.cancelled || isStopped(this.runId);
      this.journal.steps[id] = { ...this.journal.steps[id], status: cancelled ? 'cancelled' : 'failed', finishedAt: now(), note: err.message };
      this.write({ currentStep: null, status: cancelled ? 'cancelled' : 'failed' });
      if (cancelled) {
        try { markStopped(this.runId, { source: 'STOP file' }); } catch {}
      } else if (stage) {
        try { setStage(this.runId, stage, 'failed', err.message.slice(0, 240)); } catch {}
        appendTraceLocked(this.runId, {
          name: 'run:failed', stage,
          inputs: { runner: this.name, step: id },
          outputs: { status: 'failed', error: err.message },
        });
      }
      throw err;
    }
  }

  finish(status = 'done', note = '') {
    return this.write({ status, currentStep: null, finishedAt: now(), note });
  }
}
