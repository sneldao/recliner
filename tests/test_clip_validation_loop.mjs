// Deterministic validation repair loops with an operator-supplied worker:
// the first keyframe fails before video spend, the first clip fails, steering drives
// one retry at each layer (the clip retry is the sub-30 emergency rule even with clipRetries 0),
// and the repaired artifacts pass.
//   node tests/test_clip_validation_loop.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recliner-cliploop-'));
process.env.RECLINER_ROOT = tmp;
process.env.RECLINER_RUNS = path.join(tmp, 'runs');
process.env.RECLINER_MOCK = '1';
process.env.RECLINER_MIN_BALANCE = '0';
process.env.RECLINER_MAX_RUN_COST = ' ';

const { createRun, writeJson, readJson } = await import('../skill/recliner/lib/store.mjs');
const produce = (await import('../skill/recliner/bin/commands/produce.mjs')).default;

try {
  const runId = 'clip-validation-loop-test';
  createRun(runId, {});
  writeJson(runId, 'brief.json', {
    promote: 'Test boot', objective: 'remember the product', platform: 'TikTok', aspectRatio: '9:16',
  });
  writeJson(runId, 'config.json', {
    effort: 1,
    clipRetries: 0, // the <30 emergency rule still permits exactly one clip repair
    finalRetries: 1,
    audio: false,
    keyframes: true,
    parallelism: 1,
    compositor: 'ffmpeg',
  });
  writeJson(runId, 'plan.json', {
    title: 'Boot proof',
    durationSeconds: 7,
    aspectRatio: '9:16',
    endCard: { headline: 'Test boot', subline: 'proof', durationSeconds: 2 },
    scenes: [{ id: 's1', index: 1, durationSeconds: 5, prompt: 'a boot lands on wet pavement', keyframePrompt: 'a boot above wet pavement', description: 'impact' }],
  });

  const worker = path.join(tmp, 'clip_validator.py');
  fs.writeFileSync(worker, [
    'import glob, json, os',
    "run = os.environ['RECLINER_RUN_DIR']",
    "phase = os.environ.get('RECLINER_VALIDATION_PHASE', 'clip')",
    "for scene_dir in glob.glob(os.path.join(run, 'clips', '*')):",
    '    if phase == \'keyframe\':',
    '        for image in glob.glob(os.path.join(scene_dir, \'*.keyframe.png\')):',
    '            attempt = int(os.path.basename(image).split(\'.\')[0])',
    '            out = os.path.join(scene_dir, f\'{attempt}.keyframe.validation.json\')',
    '            payload = {\'score\': 10, \'passed\': False, \'reason\': \'keyframe product is unreadable\', \'steering\': \'centre the product in the first frame\'} if attempt == 1 else {\'score\': 90, \'passed\': True, \'reason\': \'keyframe passes\', \'steering\': \'\'}',
    '            json.dump(payload, open(out, \'w\'))',
    '    else:',
    '        videos = [v for v in glob.glob(os.path.join(scene_dir, \'*.mp4\')) if os.path.basename(v)[0].isdigit()]',
    '        video_attempts = sorted(int(os.path.basename(v).split(\'.\')[0]) for v in videos)',
    '        first_video_attempt = min(video_attempts) if video_attempts else None',
    '        for video in videos:',
    '            attempt = int(os.path.basename(video).split(\'.\')[0])',
    '            out = os.path.join(scene_dir, f\'{attempt}.validation.json\')',
    '            payload = {\'score\': 10, \'passed\': False, \'reason\': \'product is unreadable\', \'steering\': \'hold the product larger and steadier\'} if attempt == first_video_attempt else {\'score\': 90, \'passed\': True, \'reason\': \'retry passes\', \'steering\': \'\'}',
    '            json.dump(payload, open(out, \'w\'))',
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

  const out = await produce([runId], {
    mock: true,
    'clip-validation-command': `python3 ${worker}`,
    'validation-command': `python3 ${finalWorker}`,
  });
  assert.equal(out.status, 'done');

  const clips = readJson(runId, 'clips.json');
  const scene = clips.scenes.find((s) => s.sceneId === 's1');
  assert.equal(scene.attempts.length, 4, 'keyframe, clip and final-validation repairs each generated an attempt');
  assert.equal(scene.acceptedKeyframe, 4, 'the accepted keyframe follows the latest repaired clip attempt');
  assert.equal(scene.attempts[0].status, 'pending', 'the failed first keyframe was never animated');
  assert.equal(fs.existsSync(path.join(tmp, 'runs', runId, 'clips', 's1', '1.mp4')), false, 'no video file exists for the failed first keyframe');
  assert.equal(scene.attempts[0].keyframe.validation.score, 10);
  assert.equal(scene.attempts[1].keyframe.validation.score, 90);
  assert.equal(scene.acceptedAttempt, 4);
  assert.equal(scene.attempts[1].validation.score, 10);
  assert.equal(scene.attempts[1].validation.passed, false);
  assert.equal(scene.attempts[2].validation.score, 90);
  assert.equal(scene.attempts[2].validation.passed, true);
  assert.equal(scene.attempts[3].validation.score, 90);
  assert.equal(scene.attempts[3].validation.passed, true);

  const state = readJson(runId, 'state.json');
  const clipValidation = state.stages.find((s) => s.id === 'clip_validation');
  assert.equal(clipValidation.status, 'done');

  const traces = readJson(runId, 'traces.json');
  const keyframeRepair = traces.steps.find((s) => s.name === 'keyframe-validation:repair-round');
  assert.ok(keyframeRepair, 'keyframe repair round is persisted in the trace');
  assert.equal(keyframeRepair.outputs.failingBefore[0].attempt, 1);
  assert.equal(keyframeRepair.outputs.repairs[0].steering, 'centre the product in the first frame');
  assert.equal(keyframeRepair.outputs.acceptAfter[0].acceptedKeyframe, 2);
  const repair = traces.steps.find((s) => s.name === 'clip-validation:repair-round');
  assert.ok(repair, 'clip repair round is persisted in the trace');
  assert.equal(repair.outputs.failingBefore[0].attempt, 2);
  assert.equal(repair.outputs.repairs[0].steering, 'hold the product larger and steadier');
  assert.equal(repair.outputs.acceptAfter[0].acceptedAttempt, 3);
  const finalRepair = traces.steps.find((s) => s.name === 'final-validation:repair-round');
  assert.ok(finalRepair, 'final validation repair round is persisted in the trace');
  assert.equal(finalRepair.outputs.beforeAttempt, 1);
  assert.equal(finalRepair.outputs.afterAttempt, 2);
  assert.equal(finalRepair.outputs.actions[0].sceneId, 's1');
  assert.equal(finalRepair.outputs.actions[0].steering, 'hold the product visibly through the final frame');
  assert.equal(finalRepair.outputs.afterPassed, true);
  const result = readJson(runId, 'result.json');
  assert.equal(result.results.length, 2, 'final repair recomposed the film');
  assert.equal(result.selectedId, 'comp-2');
  const runner = readJson(runId, 'runner.json');
  assert.equal(runner.status, 'done');
  assert.equal(runner.steps.keyframes.status, 'done');
  assert.equal(runner.steps['animate-clips'].status, 'done');
  assert.equal(runner.steps['final-repair'].status, 'done');

  console.log('keyframe, clip and final validation repair loop test ok');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.RECLINER_ROOT;
  delete process.env.RECLINER_RUNS;
  delete process.env.RECLINER_MOCK;
}
