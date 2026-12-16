import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import produce from './produce.mjs';
import killbench from './killbench.mjs';
import { submitBrief } from '../../lib/effort.mjs';
import { createRun, readJson, writeJson, runPath, repoRoot } from '../../lib/store.mjs';
import { verifyTraceDocument } from '../../lib/trace-chain.mjs';
import { compareAnchor, anchorFile } from '../../lib/trace-anchor.mjs';

export const describe = 'judge [--evidence [dir]]: keyless offline proof run in mock mode; verifies runner, spend ledger, export and hash-chained trace';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_PLAN = path.join(here, '../../examples/plan.sample.json');
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function copyIfExists(files, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const [src, name] of files) if (src && fs.existsSync(src)) fs.copyFileSync(src, path.join(dest, name));
}

export default async function (args, flags) {
  const originalRoot = repoRoot();
  const originalEnv = {
    RECLINER_ROOT: process.env.RECLINER_ROOT,
    RECLINER_RUNS: process.env.RECLINER_RUNS,
    RECLINER_MOCK: process.env.RECLINER_MOCK,
    RECLINER_MAX_RUN_COST: process.env.RECLINER_MAX_RUN_COST,
    RECLINER_AUTHORIZE_SPEND: process.env.RECLINER_AUTHORIZE_SPEND,
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recliner-judge-'));
  const started = Date.now();
  let runId = null;
  try {
    process.env.RECLINER_ROOT = tmp;
    process.env.RECLINER_RUNS = path.join(tmp, 'runs');
    process.env.RECLINER_MOCK = '1';
    process.env.RECLINER_MAX_RUN_COST = '2';
    fs.mkdirSync(path.join(tmp, 'briefs'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'outputs'), { recursive: true });
    fs.cpSync(path.join(originalRoot, 'validation'), path.join(tmp, 'validation'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'briefs/judge-smoke.md'), '# Judge smoke\n\nOffline deterministic proof run.\n');

    runId = 'judge-smoke';
    createRun(runId, {});
    submitBrief(runId, {
      brief: {
        promote: 'Judge smoke artifact',
        objective: 'Prove the deterministic production control plane offline in mock mode.',
        platform: 'TikTok',
        aspectRatio: '9:16',
        raw: 'Offline deterministic proof run.',
      },
      config: { effort: 1, scenes: 2, clipSeconds: 5, clipRetries: 1, finalRetries: 1, timeBudgetMinutes: 6, compositor: 'ffmpeg', outputLongEdge: 1280 },
    }, 'file', { authorizeSpend: true });

    const plan = JSON.parse(fs.readFileSync(SAMPLE_PLAN, 'utf8'));
    plan.title = 'Judge smoke proof';
    plan.durationSeconds = 10;
    plan.scenes = plan.scenes.slice(0, 2).map((scene, i) => ({ ...scene, durationSeconds: 5, index: i }));
    plan.endCard = { ...plan.endCard, durationSeconds: 1.5 };
    writeJson(runId, 'plan.json', plan);

    // Deterministic validator fixtures make the offline proof exercise the causal repair loops,
    // not merely the happy path: first keyframe/clip/final composition fail with actionable
    // steering, retries pass, and all of it is executed by the production runner in mock mode.
    const clipWorker = path.join(tmp, 'clip_validator.py');
    fs.writeFileSync(clipWorker, [
      'import glob, json, os',
      "run = os.environ['RECLINER_RUN_DIR']",
      "phase = os.environ.get('RECLINER_VALIDATION_PHASE', 'clip')",
      "for scene_dir in glob.glob(os.path.join(run, 'clips', '*')):",
      "    if phase == 'keyframe':",
      "        for image in glob.glob(os.path.join(scene_dir, '*.keyframe.png')):",
      "            attempt = int(os.path.basename(image).split('.')[0])",
      "            out = os.path.join(scene_dir, f'{attempt}.keyframe.validation.json')",
      "            payload = {'score': 10, 'passed': False, 'reason': 'keyframe product is unreadable', 'steering': 'centre the product in the first frame'} if attempt == 1 else {'score': 90, 'passed': True, 'reason': 'keyframe passes', 'steering': ''}",
      "            json.dump(payload, open(out, 'w'))",
      "    else:",
      "        videos = [v for v in glob.glob(os.path.join(scene_dir, '*.mp4')) if os.path.basename(v)[0].isdigit()]",
      "        video_attempts = sorted(int(os.path.basename(v).split('.')[0]) for v in videos)",
      '        first_video_attempt = min(video_attempts) if video_attempts else None',
      "        for video in videos:",
      "            attempt = int(os.path.basename(video).split('.')[0])",
      "            out = os.path.join(scene_dir, f'{attempt}.validation.json')",
      "            payload = {'score': 10, 'passed': False, 'reason': 'product is unreadable', 'steering': 'hold the product larger and steadier'} if attempt == first_video_attempt else {'score': 90, 'passed': True, 'reason': 'retry passes', 'steering': ''}",
      "            json.dump(payload, open(out, 'w'))",
      '',
    ].join('\n'));
    const finalWorker = path.join(tmp, 'final_validator.py');
    fs.writeFileSync(finalWorker, [
      'import json, os',
      "run = os.environ['RECLINER_RUN_DIR']",
      "attempt = int(os.environ['RECLINER_COMPOSITION_ATTEMPT'])",
      "out = os.path.join(run, 'compositions', str(attempt), 'validation.json')",
      "payload = {'score': 20, 'passed': False, 'reason': 'product missing from the ending', 'biggestProblem': 'product missing from the ending', 'repairs': [{'sceneId': 's1', 'steering': 'hold the product visibly through the final frame'}]} if attempt == 1 else {'score': 90, 'passed': True, 'reason': 'repaired film passes', 'biggestProblem': '', 'repairs': []}",
      "json.dump(payload, open(out, 'w'))",
      '',
    ].join('\n'));

    const killbenchRunId = 'killbench-smoke';
    const killbenchResult = await killbench([killbenchRunId], {});
    const production = await produce([runId], {
      mock: true,
      'authorize-spend': true,
      compositor: 'ffmpeg',
      'clip-validation-command': `python3 ${clipWorker}`,
      'validation-command': `python3 ${finalWorker}`,
    });
    const traces = readJson(runId, 'traces.json', { steps: [] });
    const traceVerification = verifyTraceDocument(traces, { runId, requireComplete: true });
    const runner = readJson(runId, 'runner.json', {});
    const spend = readJson(runId, 'spend.json', {});
    const budget = readJson(runId, 'budget.json', {});
    const result = readJson(runId, 'result.json', {});
    const state = readJson(runId, 'state.json', {});
    const selected = result.results?.find((r) => r.id === result.selectedId);
    const finalFile = selected ? runPath(runId, selected.file) : null;
    const validationReport = selected?.technicalValidation?.report ? readJson(runId, selected.technicalValidation.report, null) : null;
    const exportedTrace = production?.export?.traces ? path.join(tmp, production.export.traces) : null;
    const exportedTraceVerification = exportedTrace && fs.existsSync(exportedTrace)
      ? verifyTraceDocument(JSON.parse(fs.readFileSync(exportedTrace, 'utf8')), { runId, requireComplete: true })
      : { ok: false, error: 'exported traces.json missing' };
    const anchorComparison = compareAnchor(runId, traceVerification);
    const keyframeRepair = traces.steps.find((step) => step.name === 'keyframe-validation:repair-round');
    const clipRepair = traces.steps.find((step) => step.name === 'clip-validation:repair-round');
    const finalRepair = traces.steps.find((step) => step.name === 'final-validation:repair-round');

    const checks = [
      ['production.completed', production?.status === 'done', production?.status],
      ['runner.persisted.terminal', runner.status === 'done' && Object.values(runner.steps || {}).every((s) => s.status === 'done'), runner.status],
      ['state.noPendingStages', (state.stages || []).every((s) => ['done', 'skipped', 'failed'].includes(s.status)), (state.stages || []).filter((s) => !['done', 'skipped', 'failed'].includes(s.status)).map((s) => `${s.id}:${s.status}`).join(',') || 'terminal'],
      ['budget.explicitlyAuthorized', budget.authorized === true, budget.source],
      ['killSwitch.propagation measured', killbenchResult.passed === true, `child ${killbenchResult.results.childProcess.latencyMs}ms; fal poll ${killbenchResult.results.falQueuePoll.latencyMs}ms`],
      ['spend.ledger.settled', (spend.outcomes || []).length > 0 && !(spend.outcomes || []).some((o) => o.outcome === 'recorded-unreserved') && (spend.reservedUsd || 0) === 0 && Object.keys(spend.reservations || {}).length === 0, `${spend.calls || 0} calls, ${Object.keys(spend.reservations || {}).length} open reservations`],
      ['artifact.finalVideo.exists', !!(finalFile && fs.existsSync(finalFile) && fs.statSync(finalFile).size > 10000), selected?.file],
      ['technicalValidation.pass', validationReport?.status === 'pass', validationReport?.status],
      ['validation.keyframeRepair closed', keyframeRepair?.outputs?.acceptAfter?.some((scene) => scene.passed === true), keyframeRepair ? `steering: ${keyframeRepair.outputs.repairs?.[0]?.steering}` : 'missing'],
      ['validation.clipRepair closed', clipRepair?.outputs?.acceptAfter?.some((scene) => scene.passed === true), clipRepair ? `steering: ${clipRepair.outputs.repairs?.[0]?.steering}` : 'missing'],
      ['validation.finalRepair closed', finalRepair?.outputs?.afterPassed === true && result.selectedId === 'comp-2', finalRepair ? `comp-${finalRepair.outputs.beforeAttempt} -> comp-${finalRepair.outputs.afterAttempt}` : 'missing'],
      ['validation.creativeEvidence available', selected?.validation && selected.validation.unavailable !== true && selected.validation.passed === true, selected?.validation ? `score ${selected.validation.score}` : 'missing'],
      ['trace.runChain intact', traceVerification.ok && traceVerification.complete, traceVerification.error || `${traceVerification.events} events`],
      ['trace.exportedChain intact', exportedTraceVerification.ok && exportedTraceVerification.complete, exportedTraceVerification.error || `${exportedTraceVerification.events} events`],
      ['trace.exportedChain matchesRun', exportedTraceVerification.head && exportedTraceVerification.head === traceVerification.head, exportedTraceVerification.head === traceVerification.head ? 'heads match' : 'exported trace head differs'],
      ['trace.terminalHead anchored', anchorComparison.matched && anchorComparison.chain.ok, anchorComparison.chain.ok ? anchorComparison.status : anchorComparison.chain.error],
      ['artifact.traceAnchor exported', !!(production.export?.traceAnchor && fs.existsSync(path.join(tmp, production.export.traceAnchor))), production.export?.traceAnchor],
    ].map(([id, passed, detail]) => ({ id, passed: !!passed, detail }));
    const scorecard = {
      artifact_type: 'judge_scorecard',
      version: 1,
      ok: checks.every((c) => c.passed),
      runId,
      duration_ms: Date.now() - started,
      mock: true,
      costUsd: spend.estimatedUsd ?? 0,
      checks,
      traceHead: traceVerification.head,
      exportedTraceHead: exportedTraceVerification.head,
      traceAnchor: anchorComparison.anchor ? { head: anchorComparison.anchor.head, status: anchorComparison.status, registryRows: anchorComparison.chain.rows } : null,
      finalVideoSha256: finalFile && fs.existsSync(finalFile) ? sha256File(finalFile) : null,
      finalVideoBytes: finalFile && fs.existsSync(finalFile) ? fs.statSync(finalFile).size : null,
      technicalValidation: selected?.technicalValidation || null,
      killbench: {
        runId: killbenchRunId,
        passed: killbenchResult.passed,
        childProcessLatencyMs: killbenchResult.results.childProcess.latencyMs,
        falQueuePollLatencyMs: killbenchResult.results.falQueuePoll.latencyMs,
        cancelHits: killbenchResult.results.falQueuePoll.cancelHits,
      },
    };
    writeJson(runId, 'judge-scorecard.json', scorecard);

    if (flags.evidence) {
      const requested = typeof flags.evidence === 'string' ? flags.evidence : 'evidence/judge-smoke';
      const dest = path.resolve(originalRoot, requested);
      copyIfExists([
        [runPath(runId, 'judge-scorecard.json'), 'judge-scorecard.json'],
        [runPath(runId, 'runner.json'), 'runner.json'],
        [runPath(runId, 'budget.json'), 'budget.json'],
        [runPath(runId, 'config.json'), 'config.json'],
        [runPath(runId, 'plan.json'), 'plan.json'],
        [runPath(runId, 'spend.json'), 'spend.json'],
        [runPath(runId, 'clips.json'), 'clips.json'],
        [runPath(runId, 'result.json'), 'result.json'],
        [runPath(runId, 'state.json'), 'state.json'],
        [runPath(runId, 'traces.json'), 'traces.json'],
        [runPath(killbenchRunId, 'killbench.json'), 'killbench.json'],
        [anchorFile(), 'trace-anchors.jsonl'],
        [production.export?.traceAnchor ? path.join(tmp, production.export.traceAnchor) : null, 'trace-anchor.json'],
        [runPath(runId, 'creative_rationale.json'), 'creative_rationale.json'],
        [runPath(runId, 'compositions/1/validation.json'), 'validation-comp1-failed.json'],
        [selected?.attempt ? runPath(runId, `compositions/${selected.attempt}/validation.json`) : null, 'validation-final.json'],
        [finalFile, 'final.mp4'],
        [selected?.technicalValidation?.report ? runPath(runId, selected.technicalValidation.report) : null, 'validation_report.json'],
        [selected?.technicalValidation?.repairPlan ? runPath(runId, selected.technicalValidation.repairPlan) : null, 'repair_plan.json'],
      ], dest);
      scorecard.evidence = path.relative(originalRoot, dest).split(path.sep).join('/');
    }

    if (!scorecard.ok) {
      const failed = checks.filter((c) => !c.passed).map((c) => c.id).join(', ');
      const err = new Error(`judge proof failed: ${failed}`);
      err.scorecard = scorecard;
      throw err;
    }
    return { ...scorecard, temp: flags.keep ? tmp : 'removed' };
  } finally {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (!flags.keep) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
