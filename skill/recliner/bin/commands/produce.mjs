import fs from 'node:fs';
import path from 'node:path';
import generateClips from './generate-clips.mjs';
import acceptClipsCmd from './accept-clips.mjs';
import { budget as runBudget } from '../../lib/scoring.mjs';
import composeCmd from './compose.mjs';
import validateOutput from './validate-output.mjs';
import rankCmd from './rank.mjs';
import exportCmd from './export.mjs';
import { readJson, writeJson, runPath, repoRoot, setStage } from '../../lib/store.mjs';
import { appendTraceLocked, updateJson } from '../../lib/lock.mjs';
import { Runner } from '../../lib/runner.mjs';
import { assertProductionPlan, checkClipArtifacts, POLICY_VERSION } from '../../lib/policy.mjs';
import { writeBudgetAuthorization, spendAuthorized } from '../../lib/spend.mjs';
import { isStopped, assertRunning } from '../../lib/stop.mjs';
import { anchorTerminalTrace, publishAnchorExternal } from '../../lib/trace-anchor.mjs';
import { repairRouteFor } from '../../lib/repair-routing.mjs';
import { sha256 } from '../../lib/trace-chain.mjs';
import { sh } from '../../lib/compositors/ffmpeg.mjs';

export const describe = 'produce <runId> [--authorize-spend] [--clip-validation-command cmd] [--validation-command cmd] [--recompose]: deterministic production runner from plan.json through export';

const truthy = (v) => v === true || v === 'true' || v === '1';

function sceneRows(runId) {
  return readJson(runId, 'clips.json', { scenes: [] }).scenes || [];
}
const exists = (runId, rel) => !!rel && fs.existsSync(runPath(runId, rel));

function allKeyframesReady(runId, plan) {
  const rows = sceneRows(runId);
  return (plan.scenes || []).every((scene) => {
    const row = rows.find((r) => r.sceneId === scene.id);
    return row?.attempts?.some((a) => a.keyframe?.file && a.keyframe.status !== 'failed' && exists(runId, a.keyframe.file));
  });
}

function allClipsReady(runId, plan) {
  const rows = sceneRows(runId);
  return (plan.scenes || []).every((scene) => {
    const row = rows.find((r) => r.sceneId === scene.id);
    return row?.attempts?.some((a) => a.file && a.status === 'generated' && exists(runId, a.file));
  });
}

function latestResult(runId) {
  const result = readJson(runId, 'result.json', { results: [] });
  const entry = [...(result.results || [])].sort((a, b) => (b.attempt || 0) - (a.attempt || 0))[0];
  return entry && exists(runId, entry.file) ? entry : null;
}

function writeUnavailableValidation(runId, entry, reason) {
  const file = runPath(runId, 'compositions', String(entry.attempt), 'validation.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const validation = {
    id: entry.id,
    attempt: entry.attempt,
    score: 50,
    passed: false,
    reason,
    unavailable: true,
    breakdown: {},
    gateResults: [],
    slopHits: [],
    biggestProblem: 'creative validation unavailable; this neutral fallback is evidence of a gap, not quality approval',
    repairs: [],
  };
  writeJson(runId, `compositions/${entry.attempt}/validation.json`, validation);
  appendTraceLocked(runId, {
    name: 'final-validation:unavailable', stage: 'final_validation',
    inputs: { attempt: entry.attempt },
    outputs: validation,
    extra: { fallback: reason },
  });
  return validation;
}

async function runValidationCommand(runId, command, extraEnv = {}) {
  await sh('/bin/sh', ['-lc', command], {
    timeoutMs: 10 * 60000,
    env: { RECLINER_RUN_ID: runId, RECLINER_RUN_DIR: runPath(runId), ...extraEnv },
    shouldStop: () => isStopped(runId),
  });
}

function validationUnavailable(reason) {
  return {
    score: 50,
    passed: false,
    reason,
    unavailable: true,
    gateResults: [],
    steering: '',
    biggestProblem: 'validation unavailable; this is evidence of a missing worker, not quality approval',
  };
}

// Validation workers are optional and operator-supplied. Missing per-artifact files are filled
// with explicit unavailable records so downstream evidence never confuses absence with approval.
function writeUnavailableArtifactValidations(runId, phase, reason) {
  const clips = readJson(runId, 'clips.json', { scenes: [] });
  const written = [];
  const present = [];
  for (const scene of clips.scenes || []) {
    for (const attempt of scene.attempts || []) {
      const keyframeFile = typeof attempt.keyframe === 'string' ? attempt.keyframe : attempt.keyframe?.file;
      const relevant = phase === 'keyframe'
        ? keyframeFile && attempt.keyframe?.status !== 'failed'
        : attempt.file && attempt.status === 'generated';
      if (!relevant) continue;
      const rel = phase === 'keyframe'
        ? `clips/${scene.sceneId}/${attempt.attempt}.keyframe.validation.json`
        : `clips/${scene.sceneId}/${attempt.attempt}.validation.json`;
      if (fs.existsSync(runPath(runId, rel))) { present.push(rel); continue; }
      writeJson(runId, rel, {
        sceneId: scene.sceneId,
        attempt: attempt.attempt,
        phase,
        ...validationUnavailable(reason),
      });
      written.push(rel);
    }
  }
  return { written, present };
}

async function validateClipArtifacts(runId, flags, phase) {
  const command = flags['clip-validation-command'] || process.env.RECLINER_CLIP_VALIDATION_COMMAND;
  let error = null;
  if (command) {
    try {
      await runValidationCommand(runId, String(command), { RECLINER_VALIDATION_PHASE: phase });
    } catch (err) {
      if (err.cancelled || isStopped(runId)) throw err;
      error = err.message;
    }
  }
  const reason = command
    ? error ? `clip validation command failed for ${phase}: ${error}` : `clip validation command completed for ${phase} but left artifact(s) unvalidated`
    : 'no clip validation worker configured (set --clip-validation-command or RECLINER_CLIP_VALIDATION_COMMAND)';
  const coverage = writeUnavailableArtifactValidations(runId, phase, reason);
  appendTraceLocked(runId, {
    name: `clip-validation:${phase}`, stage: 'clip_validation',
    inputs: { phase, commandConfigured: !!command },
    outputs: { error, unavailableWritten: coverage.written, workerFilesPresent: coverage.present, unavailable: !command || !!error || coverage.written.length > 0 },
  });
  return { command: !!command, error, coverage };
}

// Routed repair: repairRouteFor maps the failed validation to regen-seed / regen-prompt / re-pick.
// re-pick only fires when the offer still has an unused frame; otherwise it falls back cleanly to
// a steered regen-prompt and records why.
async function dispatchRepair(runId, scene, { isKeyframe, steering }) {
  const attempt = isKeyframe ? scene.acceptedKeyframe : scene.acceptedAttempt;
  let routed;
  try {
    routed = repairRouteFor(runId, scene.sceneId, attempt);
  } catch (err) {
    routed = { route: 'regen-prompt', reason: `routing unavailable (${err.message}); defaulting to steered regeneration`, escalate: false, worldFrame: null };
  }
  const record = {
    sceneId: scene.sceneId,
    fromAttempt: attempt,
    route: routed.route,
    routeReason: routed.reason,
    escalate: !!routed.escalate,
    worldFrame: routed.worldFrame || null,
    steering: null,
    fallbackFrom: null,
  };
  const base = { scene: scene.sceneId, ...(isKeyframe ? { 'keyframes-only': true } : {}) };
  if (routed.route === 'regen-seed') {
    await generateClips([runId], { ...base, 'repair-route': 'regen-seed' });
  } else if (routed.route === 're-pick' && routed.worldFrame?.file) {
    await generateClips([runId], { ...base, 'repair-route': 're-pick', 'world-frame': routed.worldFrame.file, ...(steering ? { steering } : {}) });
    record.steering = steering;
  } else {
    if (routed.route === 're-pick') record.fallbackFrom = 're-pick';
    await generateClips([runId], { ...base, 'repair-route': 'regen-prompt', steering });
    record.steering = steering;
  }
  return record;
}

function safeSteering(value, fallback) {
  const cleaned = String(value || fallback || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
  return cleaned || 'improve scene fit and craft';
}

function keyframeValidation(runId, sceneId, attempt) {
  const row = sceneRows(runId).find((s) => s.sceneId === sceneId);
  const item = row?.attempts?.find((a) => a.attempt === attempt);
  if (!item) return null;
  return typeof item.keyframe === 'object' ? item.keyframe?.validation || null : null;
}

function clipValidation(runId, sceneId, attempt) {
  const row = sceneRows(runId).find((s) => s.sceneId === sceneId);
  return row?.attempts?.find((a) => a.attempt === attempt)?.validation || null;
}

function compositionValidation(runId, entry) {
  if (!entry) return null;
  const rel = `compositions/${entry.attempt}/validation.json`;
  return readJson(runId, rel, null);
}

function finalRepairActions(validation, plan) {
  if (!validation || validation.unavailable) return [];
  const sceneIds = new Set((plan.scenes || []).map((scene) => scene.id));
  const out = [];
  for (const repair of validation.repairs || []) {
    const sceneId = typeof repair === 'string' ? repair : repair?.sceneId;
    if (!sceneIds.has(sceneId) || out.some((r) => r.sceneId === sceneId)) continue;
    out.push({
      sceneId,
      steering: safeSteering(typeof repair === 'object' && repair?.steering ? repair.steering : (validation.biggestProblem || validation.reason), 'repair the final validation finding'),
    });
    if (out.length >= 2) break;
  }
  return out;
}

function pinLatestGeneratedClips(runId, sceneIds) {
  const pinned = [];
  updateJson(runId, 'clips.json', { scenes: [] }, (doc) => {
    for (const sceneId of sceneIds) {
      const row = doc.scenes.find((s) => s.sceneId === sceneId);
      const usable = (row?.attempts || []).filter((a) => a.status === 'generated' && a.file && fs.existsSync(runPath(runId, a.file)));
      const latest = usable.sort((a, b) => b.attempt - a.attempt)[0];
      const judged = latest?.validation;
      if (row && latest && (!judged || judged.unavailable) && row.acceptedAttempt !== latest.attempt) {
        pinned.push({ sceneId, fromAttempt: row.acceptedAttempt, toAttempt: latest.attempt, reason: 'final validation steering repair; no reliable clip validation available to compare attempts' });
        row.acceptedAttempt = latest.attempt;
      }
    }
    return doc;
  });
  return pinned;
}

const TERMINAL = new Set(['run:finished', 'run:stopped', 'run:failed']);

function ensureTerminalTrace(runId, err) {
  const traces = readJson(runId, 'traces.json', { steps: [] });
  const last = traces.steps?.at(-1);
  if (!TERMINAL.has(last?.name)) {
    const cancelled = !!err?.cancelled || isStopped(runId);
    appendTraceLocked(runId, {
      name: cancelled ? 'run:stopped' : 'run:failed', stage: null,
      inputs: { runner: 'production' },
      outputs: { status: cancelled ? 'cancelled' : 'failed', error: err?.message || String(err) },
    });
  }
  return anchorTerminalTrace(runId);
}

export default async function ([runId], flags) {
  if (!runId) throw new Error('usage: produce <runId> [--authorize-spend] [--clip-validation-command cmd] [--validation-command cmd] [--recompose]');
  if (truthy(flags.mock)) process.env.RECLINER_MOCK = '1';
  assertRunning(runId);
  const plan = readJson(runId, 'plan.json');
  if (!plan) throw new Error(`No plan.json in run ${runId}. The deterministic production runner starts after scoring has selected a plan.`);
  const config = readJson(runId, 'config.json', {});
  const started = Date.now();
  if (truthy(flags['authorize-spend'])) writeBudgetAuthorization(runId, { source: 'produce-authorize-spend', authorized: true });
  const auth = spendAuthorized(runId);
  // When driven by `recliner run` the same journal already owns the upstream stages; keep its
  // name and completed steps so all nine stages live in one runner.json.
  const runnerName = readJson(runId, 'runner.json', null)?.name === 'full-pipeline' ? 'full-pipeline' : 'production';
  const runner = new Runner(runId, runnerName);

  // This command is the deterministic post-plan production spine. Stages owned by upstream research/creative
  // workers must never remain visually "pending" after output completes; mark them explicitly skipped unless
  // they already have a terminal state from that worker.
  const state = readJson(runId, 'state.json', { stages: [] });
  const outsideScope = [];
  for (const id of ['references', 'goals', 'scoring']) {
    const stage = state.stages?.find((s) => s.id === id);
    if (stage?.status === 'pending') {
      setStage(runId, id, 'skipped', 'not executed by the deterministic post-plan production runner');
      outsideScope.push(id);
    }
  }

  try {
    const policy = assertProductionPlan(plan, { runId, config });
    appendTraceLocked(runId, {
      name: 'runner:policy', stage: 'clips',
      inputs: { action: 'deterministic-production', policyVersion: POLICY_VERSION, spendAuthorized: auth.authorized, authorizationSource: auth.source },
      outputs: { allowed: true, warnings: policy.warnings, scenes: plan.scenes?.length || 0, upstreamStagesSkipped: outsideScope },
    });

    await runner.step('keyframes', 'clips', async () => {
      if (config.keyframes === false) return { skipped: true, reason: 'keyframes disabled in config' };
      const validationCommand = flags['clip-validation-command'] || process.env.RECLINER_CLIP_VALIDATION_COMMAND;
      if (validationCommand) setStage(runId, 'clip_validation', 'running', 'operator validation worker');
      const out = allKeyframesReady(runId, plan)
        ? { skipped: true, reason: 'usable keyframes already exist' }
        : await generateClips([runId], { 'keyframes-only': true });
      let validation = await validateClipArtifacts(runId, flags, 'keyframe');
      let accept = await acceptClipsCmd([runId], {});
      const repairs = [];

      // Cheap-before-expensive repair: judged keyframe failures regenerate stills before any video is paid for.
      // Explicit unavailable fallbacks never count as creative failure and therefore never trigger retries.
      const maxRetries = Math.max(1, Math.max(0, Number(config.clipRetries ?? 0))); // stills are cheap; time budget remains the gate
      let budgetStopped = false;
      if (validationCommand) {
        for (let round = 1; round <= maxRetries; round++) {
          const timeBudget = runBudget(runId);
          if (timeBudget.stopRetrying) { budgetStopped = true; break; }
          const failing = (accept.scenes || []).filter((scene) => {
            if (scene.keyframeScore == null || scene.keyframePassed !== false) return false;
            return !keyframeValidation(runId, scene.sceneId, scene.acceptedKeyframe)?.unavailable;
          });
          if (!failing.length) break;
          for (const scene of failing) {
            const judged = keyframeValidation(runId, scene.sceneId, scene.acceptedKeyframe);
            const steering = safeSteering(judged?.steering || judged?.reason, 'improve keyframe fit and craft');
            const repair = await dispatchRepair(runId, scene, { isKeyframe: true, steering });
            repairs.push({ round, phase: 'keyframe', beforeScore: scene.keyframeScore, ...repair });
          }
          validation = await validateClipArtifacts(runId, flags, 'keyframe');
          accept = await acceptClipsCmd([runId], {});
          appendTraceLocked(runId, {
            name: 'keyframe-validation:repair-round', stage: 'clip_validation',
            inputs: { round, maxRetries, budget: runBudget(runId) },
            outputs: {
              failingBefore: failing.map((scene) => ({ sceneId: scene.sceneId, attempt: scene.acceptedKeyframe, score: scene.keyframeScore, passed: scene.keyframePassed })),
              repairs: repairs.filter((r) => r.round === round && r.phase === 'keyframe'),
              acceptAfter: (accept.scenes || []).map((scene) => ({ sceneId: scene.sceneId, acceptedKeyframe: scene.acceptedKeyframe, score: scene.keyframeScore, passed: scene.keyframePassed })),
            },
            extra: { decision: 'validation-driven keyframe retry', causal_shape: 'keyframe validation failure → steering repair → regenerated still before video spend' },
          });
        }
      }
      return { generation: out, validation, accept, repairs, budgetStopped };
    }, { note: 'generate and validate one still per scene before paying for video' });

    await runner.step('animate-clips', 'clips', async () => {
      const validationCommand = flags['clip-validation-command'] || process.env.RECLINER_CLIP_VALIDATION_COMMAND;
      if (validationCommand) setStage(runId, 'clip_validation', 'running', 'operator validation worker');
      const out = allClipsReady(runId, plan)
        ? { skipped: true, reason: 'usable clips already exist' }
        : await generateClips([runId], {});
      let validation = await validateClipArtifacts(runId, flags, 'clip');
      let accept = await acceptClipsCmd([runId], {});
      const repairs = [];

      // Deterministic repair loop when a validation worker is configured. Absence of a worker is
      // explicitly unavailable evidence, not a failing creative judgment, so it never triggers retries.
      const configuredRetries = Math.max(0, Number(config.clipRetries ?? 0));
      let budgetStopped = false;
      if (validationCommand) {
        for (let round = 1; ; round++) {
          const timeBudget = runBudget(runId);
          if (timeBudget.stopRetrying) { budgetStopped = true; break; }
          const candidates = (accept.scenes || []).filter((scene) => {
            if (scene.score == null || scene.passed) return false;
            return !clipValidation(runId, scene.sceneId, scene.acceptedAttempt)?.unavailable;
          });
          const emergencyRetry = candidates.some((scene) => (scene.score ?? 100) < 30) ? 1 : 0;
          const maxRetries = Math.max(configuredRetries, emergencyRetry);
          if (round > maxRetries) break;
          const failing = candidates.filter((scene) => round <= Math.max(configuredRetries, (scene.score ?? 100) < 30 ? 1 : 0));
          if (!failing.length) break;
          for (const scene of failing) {
            const judged = clipValidation(runId, scene.sceneId, scene.acceptedAttempt);
            const steering = safeSteering(judged?.steering || judged?.reason, 'improve scene fit and craft');
            const repair = await dispatchRepair(runId, scene, { isKeyframe: false, steering });
            repairs.push({ round, beforeScore: scene.score, ...repair });
          }
          validation = await validateClipArtifacts(runId, flags, 'clip');
          accept = await acceptClipsCmd([runId], {});
          appendTraceLocked(runId, {
            name: 'clip-validation:repair-round', stage: 'clip_validation',
            inputs: { round, maxRetries, budget: runBudget(runId) },
            outputs: {
              failingBefore: failing.map((scene) => ({ sceneId: scene.sceneId, attempt: scene.acceptedAttempt, score: scene.score, passed: scene.passed })),
              repairs: repairs.filter((r) => r.round === round),
              acceptAfter: (accept.scenes || []).map((scene) => ({ sceneId: scene.sceneId, acceptedAttempt: scene.acceptedAttempt, score: scene.score, passed: scene.passed })),
            },
            extra: { decision: 'validation-driven clip retry', causal_shape: 'validation failure → steering repair → regenerated attempt' },
          });
          if (round >= maxRetries) break;
        }
      }
      if (validationCommand) setStage(runId, 'clip_validation', 'done', `operator validation worker; ${repairs.length} repair attempt(s)`);
      else setStage(runId, 'clip_validation', 'skipped', 'no clip validation worker configured; explicit unavailable fallbacks written');

      const artifactPolicy = checkClipArtifacts(runId, readJson(runId, 'clips.json', { scenes: [] }));
      if (!artifactPolicy.allowed) throw new Error(`clip artifact policy failed: ${artifactPolicy.errors.map((e) => e.message).join('; ')}`);
      return { generation: out, validation, accept, repairs, budgetStopped, artifactPolicy };
    }, { note: 'animate accepted keyframes into scene clips', completeStage: true });

    await runner.step('compose', 'composition', async () => {
      const existing = latestResult(runId);
      if (existing && !truthy(flags.recompose)) return { skipped: true, reason: `composition ${existing.id} already exists`, entry: existing };
      return composeCmd([runId], { compositor: flags.compositor });
    }, { note: 'compose accepted clips into a deliverable', completeStage: true });

    const entry = latestResult(runId);
    if (!entry) throw new Error('composition step finished without a usable result');

    await runner.step('technical-validation', 'final_validation', async () => {
      const current = latestResult(runId);
      if (current?.technicalValidation && !truthy(flags.revalidate)) return { skipped: true, technicalValidation: current.technicalValidation };
      try {
        return await validateOutput([runId], { attempt: entry.attempt });
      } catch (err) {
        if (err.cancelled || isStopped(runId)) throw err;
        appendTraceLocked(runId, {
          name: 'technical-validation:degraded', stage: 'final_validation',
          inputs: { attempt: entry.attempt },
          outputs: { error: err.message, decision: 'continue to export because technical validation must not block delivery' },
        });
        return { degraded: true, error: err.message };
      }
    }, { note: 'deterministic ffmpeg/audio QA' });

    await runner.step('creative-validation', 'final_validation', async () => {
      const file = runPath(runId, 'compositions', String(entry.attempt), 'validation.json');
      if (fs.existsSync(file)) return { skipped: true, reason: 'validation already exists' };
      const command = flags['validation-command'] || process.env.RECLINER_VALIDATION_COMMAND;
      if (command) {
        try {
          await runValidationCommand(runId, String(command), { RECLINER_COMPOSITION_ATTEMPT: String(entry.attempt) });
        } catch (err) {
          if (err.cancelled || isStopped(runId)) throw err;
          return writeUnavailableValidation(runId, entry, `validation command failed: ${err.message}`);
        }
        if (!fs.existsSync(file)) return writeUnavailableValidation(runId, entry, `validation command completed but did not write compositions/${entry.attempt}/validation.json`);
        return { command: true, file: `compositions/${entry.attempt}/validation.json` };
      }
      return writeUnavailableValidation(runId, entry, 'no validation worker configured (set --validation-command or RECLINER_VALIDATION_COMMAND)');
    }, { note: 'creative final review or an explicitly labelled unavailable fallback' });

    await runner.step('final-repair', 'final_validation', async () => {
      const command = flags['validation-command'] || process.env.RECLINER_VALIDATION_COMMAND;
      const maxRetries = Math.max(0, Number(config.finalRetries ?? 0));
      if (!command) return { skipped: true, reason: 'no final validation worker configured' };
      if (!maxRetries) return { skipped: true, reason: 'config.finalRetries is 0' };

      const rounds = [];
      let current = latestResult(runId);
      let validation = compositionValidation(runId, current);
      let budgetStopped = false;
      for (let round = 1; round <= maxRetries; round++) {
        const timeBudget = runBudget(runId);
        if (timeBudget.stopRetrying) { budgetStopped = true; break; }
        const actions = validation?.passed === false ? finalRepairActions(validation, plan) : [];
        if (!actions.length) return { skipped: rounds.length === 0, reason: rounds.length ? 'repair loop finished' : 'no actionable validation repair', rounds };
        const roundRecord = { round, beforeAttempt: current.attempt, beforeScore: validation.score, actions, errors: [] };
        try {
          for (const action of actions) await generateClips([runId], { scene: action.sceneId, steering: action.steering });
          await validateClipArtifacts(runId, flags, 'clip');
          const accept = await acceptClipsCmd([runId], {});
          const pinned = pinLatestGeneratedClips(runId, actions.map((a) => a.sceneId));
          const composition = await composeCmd([runId], { compositor: flags.compositor });
          current = composition;
          let technical = null;
          try { technical = await validateOutput([runId], { attempt: composition.attempt }); }
          catch (err) {
            if (err.cancelled || isStopped(runId)) throw err;
            roundRecord.errors.push(`technical validation degraded: ${err.message}`);
          }
          const file = runPath(runId, 'compositions', String(composition.attempt), 'validation.json');
          try {
            await runValidationCommand(runId, String(command), { RECLINER_COMPOSITION_ATTEMPT: String(composition.attempt) });
          } catch (err) {
            if (err.cancelled || isStopped(runId)) throw err;
            roundRecord.errors.push(`validation command failed: ${err.message}`);
          }
          validation = fs.existsSync(file) ? compositionValidation(runId, composition) : null;
          if (!validation) {
            validation = writeUnavailableValidation(runId, composition, 'validation command did not write a repaired-composition validation');
            roundRecord.errors.push('validation command did not write a validation file');
          }
          Object.assign(roundRecord, {
            afterAttempt: composition.attempt,
            afterScore: validation.score,
            afterPassed: validation.passed,
            technicalStatus: technical?.status || composition.technicalValidation?.status || null,
            pinned,
            accept: (accept.scenes || []).map((scene) => ({ sceneId: scene.sceneId, acceptedAttempt: scene.acceptedAttempt, score: scene.score, passed: scene.passed })),
          });
        } catch (err) {
          if (err.cancelled || isStopped(runId)) throw err;
          roundRecord.errors.push(err.message);
        }
        rounds.push(roundRecord);
        appendTraceLocked(runId, {
          name: 'final-validation:repair-round', stage: 'final_validation',
          inputs: { round, maxRetries, budget: runBudget(runId) },
          outputs: roundRecord,
          extra: { decision: 'validation-driven final repair', causal_shape: 'final validation failure → scene steering repair → recomposed and revalidated attempt' },
        });
        if (validation?.passed || roundRecord.errors.length) break;
      }
      return { skipped: rounds.length === 0, rounds, budgetStopped, finalAttempt: latestResult(runId)?.attempt || null };
    }, { note: 'apply at most config.finalRetries validation-driven recomposition loops' });

    await runner.step('rank', 'final_validation', async () => rankCmd([runId], {}), { note: 'select the highest-scoring composition', completeStage: true });

    let exported;
    await runner.step('export', 'output', async () => {
      exported = await exportCmd([runId], { deferTerminal: true });
      return exported;
    }, { note: 'copy final artifacts to outputs/' });

    runner.finish('done', `exported ${exported?.video || 'video'}`);
    // Bind the exported artifact digests into the terminal step so the trace anchor pins
    // final.mp4 and plan.json, not just the event sequence.
    const artifacts = {};
    try {
      const finalFile = exported?.video ? path.join(repoRoot(), exported.video) : null;
      if (finalFile && fs.existsSync(finalFile)) {
        const buf = fs.readFileSync(finalFile);
        artifacts.finalVideoSha256 = sha256(buf);
        artifacts.finalVideoBytes = buf.length;
      }
    } catch {}
    try { artifacts.planSha256 = sha256(fs.readFileSync(runPath(runId, 'plan.json'))); } catch {}
    appendTraceLocked(runId, {
      name: 'run:finished', stage: 'output',
      inputs: { runner: runnerName },
      outputs: { status: 'done', export: exported, artifacts: Object.keys(artifacts).length ? artifacts : undefined, duration_ms: Date.now() - started },
    });
    // export necessarily copies traces before the runner can close its own journal. Refresh the exported
    // copy after the terminal production step so the delivered artifact is the complete canonical trace.
    if (exported?.traces) {
      fs.copyFileSync(runPath(runId, 'traces.json'), path.join(repoRoot(), exported.traces));
    }
    const anchor = anchorTerminalTrace(runId);
    // Optional external anchoring: POST the signed anchor to an operator webhook so the head is
    // also pinned outside this filesystem. The receipt is recorded with the anchor artifact.
    const webhookUrl = flags['anchor-webhook'] || process.env.RECLINER_ANCHOR_WEBHOOK || null;
    const external = webhookUrl ? await publishAnchorExternal(anchor, webhookUrl) : null;
    let anchorFileOut = null;
    if (exported?.traces) {
      anchorFileOut = path.join(path.dirname(path.join(repoRoot(), exported.traces)), 'trace-anchor.json');
      fs.writeFileSync(anchorFileOut, `${JSON.stringify({ artifact_type: 'trace_anchor', ...anchor, ...(external ? { external } : {}) }, null, 2)}\n`);
    }
    return { runId, status: 'done', export: { ...exported, traceAnchor: anchorFileOut ? path.relative(repoRoot(), anchorFileOut).split(path.sep).join('/') : null }, traceAnchor: { head: anchor.head, file: 'runs/trace-anchors.jsonl' }, duration_ms: Date.now() - started };
  } catch (err) {
    if (!err.cancelled && !isStopped(runId)) runner.finish('failed', err.message);
    else runner.finish('cancelled', err.message);
    try { ensureTerminalTrace(runId, err); } catch {}
    throw err;
  }
}
