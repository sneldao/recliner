// End-to-end deterministic runner: `recliner run` executes all nine stages in one runner.json,
// mock generation produces a real exported artifact, the anchored trace verifies (signatures,
// artifact digests), repair routing exercises regen-seed -> regen-prompt -> re-pick, runs fail
// closed with no generator/scorer, resume and the STOP kill switch terminalize cleanly.
//   node tests/test_end_to_end_run.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recliner-e2e-'));
process.env.RECLINER_ROOT = tmp;
process.env.RECLINER_RUNS = path.join(tmp, 'runs');
process.env.RECLINER_MOCK = '1';
process.env.RECLINER_MIN_BALANCE = '0';
process.env.RECLINER_MAX_RUN_COST = ' ';

const { createRun, writeJson, readJson, runPath } = await import('../skill/recliner/lib/store.mjs');
const { appendTrace, appendTraceLocked } = await import('../skill/recliner/lib/store.mjs');
const { verifyTraceDocument } = await import('../skill/recliner/lib/trace-chain.mjs');
const { anchorTerminalTrace, verifyAnchorSignature, anchorForRun } = await import('../skill/recliner/lib/trace-anchor.mjs');
const run = (await import('../skill/recliner/bin/commands/run.mjs')).default;
const verifyTrace = (await import('../skill/recliner/bin/commands/verify-trace.mjs')).default;

const BRIEF = path.join(repoRootDir, 'briefs', '01-ep-133.md');

// ---------------------------------------------------------------- 1. Full mock run: all 9 stages
{
  const passWorker = path.join(tmp, 'pass_validator.py');
  fs.writeFileSync(passWorker, [
    'import glob, json, os',
    "run = os.environ['RECLINER_RUN_DIR']",
    "phase = os.environ.get('RECLINER_VALIDATION_PHASE', 'clip')",
    'suffix = \'.keyframe.validation.json\' if phase == \'keyframe\' else \'.validation.json\'',
    "for scene_dir in glob.glob(os.path.join(run, 'clips', '*')):",
    "    for media in glob.glob(os.path.join(scene_dir, '*')):",
    "        base = os.path.basename(media)",
    '        if not base[0].isdigit(): continue',
    '        attempt = int(base.split(\'.\')[0])',
    '        json.dump({\'score\': 90, \'passed\': True, \'reason\': \'passes\'}, open(os.path.join(scene_dir, f\'{attempt}{suffix}\'), \'w\'))',
    '',
  ].join('\n'));
  const out = await run([BRIEF], { mock: true, 'authorize-spend': true, effort: 1, compositor: 'ffmpeg', 'clip-validation-command': `python3 ${passWorker}` });
  const runId = out.runId;
  assert.equal(out.status, 'done', JSON.stringify(out).slice(0, 400));
  const state = readJson(runId, 'state.json');
  for (const s of state.stages) assert.equal(s.status, 'done', `stage ${s.id} is ${s.status}`);
  const journal = readJson(runId, 'runner.json');
  assert.equal(journal.name, 'full-pipeline', 'one unified runner journal');
  assert.equal(journal.status, 'done');
  for (const step of ['ingest-brief', 'gather-references', 'generate-goals', 'score-and-plan', 'keyframes', 'animate-clips', 'compose', 'rank', 'export']) {
    assert.equal(journal.steps?.[step]?.status, 'done', `runner step ${step}`);
  }
  for (const f of ['plan.json', 'goals.json', 'scores.json', 'references.json', 'trust-scan.json']) {
    assert.ok(fs.existsSync(runPath(runId, f)), `${f} must exist`);
  }
  const goals = readJson(runId, 'goals.json');
  assert.equal(goals.generator, 'deterministic-offline');
  const combos = new Set(goals.goals.map((g) => `${g.styleTags?.modality}+${g.styleTags?.hookType}`));
  assert.equal(combos.size, goals.goals.length, 'offline goals are genuinely distinct');
  assert.ok(fs.existsSync(path.join(tmp, out.export.video)), 'final.mp4 exported');

  const v = await verifyTrace([runId], { 'require-complete': true, 'require-anchor': true, 'verify-artifacts': true });
  assert.equal(v.ok, true, v.error);
  assert.ok(v.artifacts.every((c) => c.matched), 'artifact digests match');
  console.log(`ok  recliner run completes all 9 stages; trace verified (run ${runId})`);

  // Resume: re-running on the finished run is a clean no-op that still reports done.
  const again = await run([], { 'run-id': runId, mock: true });
  assert.equal(again.status, 'done', 'resume is idempotent');
  console.log('ok  --run-id resume is idempotent after completion');
}

// ------------------------------------------------- 2. Signed anchors: Ed25519 + HMAC + tamper
{
  const runId = 'sig-test';
  createRun(runId, {});
  appendTrace(runId, { name: 'brief', stage: 'brief' });
  appendTrace(runId, { name: 'run:finished', stage: 'output', outputs: { status: 'done' } });

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const anchor = anchorTerminalTrace(runId, { signingKey: pem });
  assert.equal(anchor.signatureAlg, 'ed25519');
  assert.ok(anchor.publicKeyPem && anchor.keyFingerprint && anchor.gitHead !== undefined);
  const good = verifyAnchorSignature(anchor);
  assert.equal(good.valid, true, good.error);
  // Tamper: a modified body must not verify.
  const tampered = { ...anchor, head: 'f'.repeat(64) };
  assert.equal(verifyAnchorSignature(tampered).valid, false, 'tampered Ed25519 anchor must fail');
  const v = await verifyTrace([runId], { 'require-complete': true, 'require-anchor': true, 'require-signature': true });
  assert.equal(v.ok, true, v.error);
  console.log('ok  Ed25519-signed anchor verifies and tampering fails closed');

  const runId2 = 'hmac-test';
  createRun(runId2, {});
  appendTrace(runId2, { name: 'run:finished', stage: 'output' });
  const h = anchorTerminalTrace(runId2, { signingKey: 'shared-hmac-secret-for-test' });
  assert.equal(h.signatureAlg, 'hmac-sha256');
  assert.equal(verifyAnchorSignature(h, { signingKey: 'shared-hmac-secret-for-test' }).valid, true);
  assert.equal(verifyAnchorSignature(h, { signingKey: 'wrong-secret' }).valid, false);
  // An unsigned anchor run must fail --require-signature.
  const runId3 = 'unsigned-test';
  createRun(runId3, {});
  appendTrace(runId3, { name: 'run:finished', stage: 'output' });
  const saved = process.env.RECLINER_ANCHOR_SIGNING_KEY;
  delete process.env.RECLINER_ANCHOR_SIGNING_KEY;
  anchorTerminalTrace(runId3);
  const rej = await verifyTrace([runId3], { 'require-complete': true, 'require-anchor': true, 'require-signature': true }).then(() => null).catch((e) => e);
  assert.ok(rej && /signature/i.test(rej.message), 'unsigned anchor must fail --require-signature');
  if (saved) process.env.RECLINER_ANCHOR_SIGNING_KEY = saved;
  console.log('ok  HMAC anchors verify; wrong keys and unsigned anchors fail closed');
}

// ------------------------------------- 3. Repair routing: regen-seed -> regen-prompt -> re-pick
{
  const runId = 'repair-route-test';
  createRun(runId, {});
  writeJson(runId, 'brief.json', { promote: 'Test sampler', objective: 'share something funny', platform: 'TikTok', aspectRatio: '9:16' });
  writeJson(runId, 'config.json', { effort: 1, clipRetries: 3, finalRetries: 0, audio: false, keyframes: true, parallelism: 1, compositor: 'ffmpeg' });
  writeJson(runId, 'plan.json', {
    title: 'Sampler in cartoon world', durationSeconds: 7, aspectRatio: '9:16',
    endCard: { headline: 'Sampler', subline: 'see it', durationSeconds: 2 },
    scenes: [{ id: 's1', index: 1, durationSeconds: 5, prompt: 'a sampler lands in a cartoon meadow', keyframePrompt: 'cartoon meadow still', description: 'collision' }],
  });
  writeJson(runId, 'world-offer.json', {
    offer: [
      { id: 'bbb/001', file: 'worlds/big-buck-bunny-cartoon/frames/001.jpg', world: 'big-buck-bunny-cartoon', productSlot: 'object on the grass', mood: 'gentle', description: 'cartoon meadow' },
      { id: 'bbb/002', file: 'worlds/big-buck-bunny-cartoon/frames/002.jpg', world: 'big-buck-bunny-cartoon', productSlot: 'object centre', mood: 'gentle', description: 'cartoon glade' },
    ],
  });
  const worker = path.join(tmp, 'repair_validator.py');
  fs.writeFileSync(worker, [
    'import glob, json, os',
    "run = os.environ['RECLINER_RUN_DIR']",
    "phase = os.environ.get('RECLINER_VALIDATION_PHASE', 'clip')",
    "for scene_dir in glob.glob(os.path.join(run, 'clips', '*')):",
    '    if phase == \'keyframe\':',
    '        for image in glob.glob(os.path.join(scene_dir, \'*.keyframe.png\')):',
    '            attempt = int(os.path.basename(image).split(\'.\')[0])',
    '            json.dump({\'score\': 90, \'passed\': True, \'reason\': \'still passes\'}, open(os.path.join(scene_dir, f\'{attempt}.keyframe.validation.json\'), \'w\'))',
    '    else:',
    '        for video in [v for v in glob.glob(os.path.join(scene_dir, \'*.mp4\')) if os.path.basename(v)[0].isdigit()]:',
    '            attempt = int(os.path.basename(video).split(\'.\')[0])',
    '            out = os.path.join(scene_dir, f\'{attempt}.validation.json\')',
    '            if attempt == 1 or attempt == 2:',
    '                payload = {\'score\': 10, \'passed\': False, \'fix\': \'anatomy_or_object_slop\', \'reason\': \'melted object\', \'steering\': \'simplify the object\'}',
    '            elif attempt == 3:',
    '                payload = {\'score\': 20, \'passed\': False, \'gateResults\': [{\'id\': \'world_collision.ip_safe\', \'passed\': False}], \'reason\': \'world fit is wrong\', \'steering\': \'pick another world\'}',
    '            else:',
    '                payload = {\'score\': 90, \'passed\': True, \'reason\': \'passes\'}',
    '            json.dump(payload, open(out, \'w\'))',
    '',
  ].join('\n'));

  const produce = (await import('../skill/recliner/bin/commands/produce.mjs')).default;
  const out = await produce([runId], {
    mock: true, 'authorize-spend': true,
    'clip-validation-command': `python3 ${worker}`,
  });
  assert.equal(out.status, 'done', 'repair run completes');
  const clips = readJson(runId, 'clips.json');
  const s1 = clips.scenes.find((s) => s.sceneId === 's1');
  const routes = s1.attempts.map((a) => a.repairRoute).filter(Boolean);
  assert.deepEqual(routes, ['regen-seed', 'regen-prompt', 're-pick'], JSON.stringify(s1.attempts.map((a) => [a.attempt, a.repairRoute])));
  const repick = s1.attempts.find((a) => a.repairRoute === 're-pick');
  assert.equal(repick.keyframe?.worldAnchor?.id, 'bbb/001', 're-pick records the world frame on the attempt');
  const traces = readJson(runId, 'traces.json');
  const rounds = traces.steps.filter((s) => s.name === 'clip-validation:repair-round');
  assert.ok(rounds.some((r) => r.outputs?.repairs?.some((x) => x.route === 're-pick' && x.worldFrame?.id === 'bbb/001')), 'repair-round trace records the route');
  console.log('ok  repair routing exercised regen-seed -> regen-prompt -> re-pick with worldFrame metadata');
}

// --------------------------------------------------------------- 4. Fail closed without a worker
{
  const runId = 'fail-closed-test';
  createRun(runId, {});
  const savedMock = process.env.RECLINER_MOCK;
  const keys = ['RECLINER_LLM_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'JEV_API_KEY', 'TYPESAFE_API_KEY', 'TAVILY_API_KEY', 'PARALLEL_API_KEY'];
  const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.RECLINER_MOCK = '0';
  const err = await run([BRIEF], { 'run-id': runId }).then(() => null).catch((e) => e);
  assert.ok(err && /no goal generator|LLM/i.test(err.message), `expected fail-closed, got ${err}`);
  for (const k of keys) if (saved[k] !== undefined) process.env[k] = saved[k];
  process.env.RECLINER_MOCK = savedMock;
  console.log('ok  a non-mock run without any goal generator fails closed');
}

// --------------------------------------------------------------- 5. STOP file cancellation
{
  const runId = 'stop-run-test';
  createRun(runId, {});
  fs.writeFileSync(runPath(runId, 'STOP'), JSON.stringify({ at: new Date().toISOString(), source: 'test' }));
  const err = await run([BRIEF], { 'run-id': runId, mock: true }).then(() => null).catch((e) => e);
  assert.ok(err?.cancelled, `expected cancelled error, got ${err}`);
  const journal = readJson(runId, 'runner.json');
  assert.equal(journal.status, 'cancelled');
  const state = readJson(runId, 'state.json');
  assert.equal(state.status, 'cancelled');
  const traces = readJson(runId, 'traces.json');
  assert.equal(traces.steps.at(-1).name, 'run:stopped', 'terminal stop evidence recorded');
  const v = verifyTraceDocument(traces, { runId, requireComplete: true });
  assert.equal(v.ok, true, v.error);
  assert.ok(anchorForRun(runId), 'cancelled run is still anchored');
  console.log('ok  STOP file cancels the run and terminalizes journal, state, trace and anchor');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('end-to-end run tests passed');
