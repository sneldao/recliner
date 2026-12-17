// recliner run <brief.md> — the end-to-end deterministic runner. One command, all nine stages,
// one runner.json. Upstream stages (brief → references → goals → scoring) run here through
// preproduce.mjs; production (clips → output) is produce.mjs on the same journal.
import fs from 'node:fs';
import path from 'node:path';
import { createRun, newRunId, runDir, readJson, setStage } from '../../lib/store.mjs';
import { appendTraceLocked } from '../../lib/lock.mjs';
import { Runner } from '../../lib/runner.mjs';
import { isStopped, markStopped } from '../../lib/stop.mjs';
import { anchorTerminalTrace } from '../../lib/trace-anchor.mjs';
import { ingestBrief, gatherReferences, generateGoals, scoreAndPlan } from '../../lib/preproduce.mjs';
import produce from './produce.mjs';

export const describe = 'run <brief.md> [--mock] [--offline] [--authorize-spend] [--effort n] [--slug s] [--run-id id] [--creative-mode id] [--audience-objective id] [--assurance-mode id] [--compositor ffmpeg|blender] [--clip-validation-command cmd] [--validation-command cmd] [--goals-command cmd] [--reference-command cmd] [--attach file] [--ref-url url] [--allow-local] [--anchor-webhook url]: the full nine-stage pipeline, unattended';

const truthy = (v) => v === true || v === 'true' || v === '1';
const TERMINAL = new Set(['run:finished', 'run:stopped', 'run:failed']);

function ensureTerminalTrace(runId, err) {
  const traces = readJson(runId, 'traces.json', { steps: [] });
  if (!TERMINAL.has(traces.steps?.at(-1)?.name)) {
    const cancelled = !!err?.cancelled || isStopped(runId);
    appendTraceLocked(runId, {
      name: cancelled ? 'run:stopped' : 'run:failed', stage: null,
      inputs: { runner: 'full-pipeline' },
      outputs: { status: cancelled ? 'cancelled' : 'failed', error: err?.message || String(err) },
    });
  }
  try { return anchorTerminalTrace(runId); } catch { return null; }
}

export default async function ([briefArg], flags) {
  if (truthy(flags.mock)) process.env.RECLINER_MOCK = '1';
  const offline = truthy(flags.offline);

  let runId = flags['run-id'] || null;
  if (runId) {
    if (!fs.existsSync(path.join(runDir(runId), 'state.json'))) throw new Error(`No run ${runId}`);
  } else {
    if (!briefArg) throw new Error('usage: run <brief.md> [--mock] [--offline] [--run-id id] ...');
    runId = newRunId(flags.slug || path.basename(String(briefArg)).replace(/\.md$/, '') || 'run');
    createRun(runId, { briefFile: briefArg });
  }
  // Mock mode is part of the run's identity: a fixtured run must never resume into real paid
  // generation (or the reverse). The first start records it; a resume with no explicit flag
  // inherits what the run already is.
  const cfgPath = path.join(runDir(runId), 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch {}
  let mock = truthy(flags.mock) || process.env.RECLINER_MOCK === '1';
  if (!mock && cfg.mock === true) { mock = true; process.env.RECLINER_MOCK = '1'; }
  if (mock && cfg.mock !== true) {
    cfg.mock = true;
    try { fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n'); } catch {}
  }
  const briefFile = briefArg && fs.existsSync(path.resolve(String(briefArg))) ? path.resolve(String(briefArg)) : null;
  const attachments = [flags.attach].flat().filter((x) => typeof x === 'string');
  const refUrls = [flags['ref-url']].flat().filter((x) => typeof x === 'string');

  const runner = new Runner(runId, 'full-pipeline');
  const stop = () => isStopped(runId);

  try {
    await runner.step('ingest-brief', 'brief', async () => ingestBrief(runId, {
      briefFile,
      briefText: briefArg && !briefFile ? String(briefArg) : null,
      attachments,
      flags,
    }), { note: 'scan, parse and submit the brief', completeStage: false });

    await runner.step('gather-references', 'references', async () => gatherReferences(runId, {
      offline, mock,
      referenceCommand: flags['reference-command'] || null,
      refUrls,
      allowLocal: !!flags['allow-local'],
      shouldStop: stop,
    }), { note: 'operator command, ref urls, search, or an honest offline artifact' });

    await runner.step('generate-goals', 'goals', async () => generateGoals(runId, {
      offline, mock,
      goalsCommand: flags['goals-command'] || null,
      shouldStop: stop,
    }), { note: 'operator command, quarantined LLM, or deterministic offline goals' });

    await runner.step('score-and-plan', 'scoring', async () => scoreAndPlan(runId, {
      offline, mock, shouldStop: stop,
    }), { note: 'Jev, quarantined LLM scorer, or deterministic rubric' });

    // Same journal, same run: production owns stages 4-8 and terminalizes the trace.
    const out = await produce([runId], {
      ...flags,
      mock,
      'authorize-spend': flags['authorize-spend'],
      'anchor-webhook': flags['anchor-webhook'],
    });
    return { runId, ...out };
  } catch (err) {
    const cancelled = !!err.cancelled || isStopped(runId);
    if (cancelled) {
      try { markStopped(runId, { source: 'STOP file' }); } catch {}
      runner.finish('cancelled', err.message);
    } else {
      runner.finish('failed', err.message);
    }
    ensureTerminalTrace(runId, err);
    const e = new Error(`run ${runId} ${cancelled ? 'cancelled' : 'failed'}: ${err.message}`);
    e.cancelled = cancelled;
    e.runId = runId;
    throw e;
  }
}
