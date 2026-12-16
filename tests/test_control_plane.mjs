// Control-plane guardrails added after the Agentware review: tamper-evident traces,
// atomic spend reservation, explicit budget authorization, filesystem containment,
// production policy and subprocess cancellation.
//   node tests/test_control_plane.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { spawn } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recliner-controltest-'));
process.env.RECLINER_ROOT = tmp;
process.env.RECLINER_RUNS = path.join(tmp, 'runs');
process.env.RECLINER_MOCK = '0';
process.env.RECLINER_AUTHORIZE_SPEND = '0';
// A single-space sentinel prevents loadEnv() from filling the developer checkout's real .env
// while still counting as unset for spendAuthorized (it is trimmed there).
process.env.RECLINER_MAX_RUN_COST = ' ';
process.env.RECLINER_MIN_BALANCE = '0';

const { createRun, appendTrace, readJson, writeJson, runPath } = await import('../skill/recliner/lib/store.mjs');
const { verifyTraceDocument } = await import('../skill/recliner/lib/trace-chain.mjs');
const { anchorTerminalTrace, compareAnchor, verifyAnchorChain, anchorFile } = await import('../skill/recliner/lib/trace-anchor.mjs');
const { reserveSpend, settleSpend, releaseSpend, spendState, spendAuthorized, writeBudgetAuthorization } = await import('../skill/recliner/lib/spend.mjs');
const { checkProductionPlan } = await import('../skill/recliner/lib/policy.mjs');
const { safeRunPath } = await import('../skill/recliner/lib/paths.mjs');
const { sh } = await import('../skill/recliner/lib/compositors/ffmpeg.mjs');
const { markStopped } = await import('../skill/recliner/lib/stop.mjs');
const { run: falRun } = await import('../skill/recliner/lib/fal.mjs');

// 1. Audit chain: a sealed trace verifies, and both content edits and deleted steps are detected.
{
  const runId = 'chain-test';
  createRun(runId, {});
  appendTrace(runId, { name: 'brief', stage: 'brief', outputs: { value: 1 } });
  appendTrace(runId, { name: 'work', stage: 'clips', outputs: { value: 2 } });
  appendTrace(runId, { name: 'run:finished', stage: 'output' });
  const file = runPath(runId, 'traces.json');
  const good = verifyTraceDocument(JSON.parse(fs.readFileSync(file, 'utf8')), { runId, requireComplete: true });
  assert.strictEqual(good.ok, true, good.error);
  assert.strictEqual(good.events, 3);

  const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
  edited.steps[0].outputs.value = 99;
  const badEdit = verifyTraceDocument(edited, { runId });
  assert.strictEqual(badEdit.ok, false);
  assert.match(badEdit.error, /content changed/);

  const truncated = JSON.parse(fs.readFileSync(file, 'utf8'));
  truncated.steps.splice(1, 1);
  const badDelete = verifyTraceDocument(truncated, { runId });
  assert.strictEqual(badDelete.ok, false);
  assert.match(badDelete.error, /prev does not match|no terminal/);

  const anchor = anchorTerminalTrace(runId);
  assert.strictEqual(anchor.head, good.head);
  assert.strictEqual(compareAnchor(runId, good).matched, true);
  assert.strictEqual(verifyAnchorChain().ok, true);
  const changedHead = { ...good, head: '0'.repeat(64) };
  assert.strictEqual(compareAnchor(runId, changedHead).status, 'mismatch');
  fs.appendFileSync(anchorFile(), 'not-json\n');
  assert.strictEqual(verifyAnchorChain().ok, false, 'anchor registry tampering is detected');
  fs.rmSync(anchorFile(), { force: true });
  console.log('ok  hash-chained traces verify, detect edit/deletion tampering and cross-check terminal anchors');
}

// 2. Budget authorization and atomic reservation: no silent default authorization; parallel
//    reservations share one ledger and cannot collectively overshoot the cap.
{
  const runId = 'spend-test';
  createRun(runId, {});
  assert.strictEqual(spendAuthorized(runId).authorized, false, 'a cap alone is a limit, not permission to spend');
  process.env.RECLINER_AUTHORIZE_SPEND = '1';
  assert.strictEqual(spendAuthorized(runId).source, 'RECLINER_AUTHORIZE_SPEND');
  process.env.RECLINER_AUTHORIZE_SPEND = '0';
  writeBudgetAuthorization(runId, { source: 'test', authorized: true });
  assert.strictEqual(spendAuthorized(runId).authorized, true);
  process.env.RECLINER_MAX_RUN_COST = '0.10';

  const first = reserveSpend(runId, 'test/video', 0.06);
  assert.ok(first?.id, 'first reservation succeeds');
  assert.throws(() => reserveSpend(runId, 'test/video', 0.05), /cost cap reached/, '0.06 + 0.05 must not cross a $0.10 cap');
  settleSpend(runId, first.id, { endpoint: 'test/video', status: 'ok', costEstimated: 0.04 }, 'completed');
  const second = reserveSpend(runId, 'test/video', 0.05);
  assert.ok(second?.id, 'after settlement the remaining budget can be reserved');
  releaseSpend(runId, second.id, 'test release');
  const state = spendState(runId);
  assert.strictEqual(state.estimatedUsd, 0.04);
  assert.strictEqual(state.reservedUsd, 0);
  assert.strictEqual(state.calls, 1);
  assert.ok(state.outcomes.some((o) => o.outcome === 'completed'));
  assert.ok(state.outcomes.some((o) => o.outcome === 'released'));
  console.log('ok  budget authorization and atomic pre-submit reservations enforce one shared cap');
}

// 2b. Real cross-process concurrency: eight simultaneous reservation attempts for 60% of
//     the same cap must produce exactly one winner, never multiple overlapping reservations.
{
  const runId = 'spend-race-test';
  createRun(runId, {});
  writeBudgetAuthorization(runId, { source: 'test', authorized: true });
  process.env.RECLINER_MAX_RUN_COST = '0.10';
  const code = `
    const { reserveSpend } = await import(${JSON.stringify(new URL('../skill/recliner/lib/spend.mjs', import.meta.url).href)});
    reserveSpend('spend-race-test', 'test/video', 0.06);
  `;
  const workers = Array.from({ length: 8 }, (_, i) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, RECLINER_RUNS: process.env.RECLINER_RUNS, RECLINER_ROOT: process.env.RECLINER_ROOT },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (status) => resolve({ i, status, stderr }));
  }));
  const results = await Promise.all(workers);
  const winners = results.filter((r) => r.status === 0);
  assert.strictEqual(winners.length, 1, `expected exactly one reservation winner, got ${JSON.stringify(results.map((r) => [r.status, r.stderr.slice(0, 100)]))}`);
  const state = spendState(runId);
  assert.strictEqual(Object.keys(state.reservations).length, 1);
  assert.ok(state.reservedUsd <= 0.06 + 1e-9);
  releaseSpend(runId, Object.keys(state.reservations)[0], 'race test cleanup');
  console.log('ok  cross-process reservation race yields exactly one winner under the shared cap');
}

// 3. Filesystem containment: traversal and symlinks out of the run folder are refused.
{
  const runId = 'paths-test';
  createRun(runId, {});
  assert.throws(() => safeRunPath(runId, '../outside.mp4'), /escapes|absolute/);
  fs.writeFileSync(path.join(tmp, 'secret.mp4'), 'secret');
  fs.symlinkSync(path.join(tmp, 'secret.mp4'), runPath(runId, 'link.mp4'));
  assert.throws(() => safeRunPath(runId, 'link.mp4'), /symlink escapes/);
  fs.mkdirSync(path.join(tmp, 'outside-dir'), { recursive: true });
  fs.symlinkSync(path.join(tmp, 'outside-dir'), runPath(runId, 'link-dir'), 'dir');
  assert.throws(() => safeRunPath(runId, 'link-dir/not-created-yet.mp4'), /symlink escapes/, 'nonexistent children of symlinked parents are also contained');
  console.log('ok  run artifact paths are contained, including symlink escape attempts');
}

// 4. Production policy: malformed model-written plans are denied before any paid call.
{
  const good = {
    title: 'ok', durationSeconds: 6,
    scenes: [
      { id: 's1', durationSeconds: 3, prompt: 'one', keyframePrompt: 'one still' },
      { id: 's2', durationSeconds: 3, prompt: 'two', keyframePrompt: 'two still' },
    ],
  };
  assert.strictEqual(checkProductionPlan(good).allowed, true);
  const bad = {
    durationSeconds: 999,
    scenes: [
      { id: 's1', durationSeconds: 3, prompt: 'one' },
      { id: 's1', durationSeconds: 99, prompt: 'duplicate' },
    ],
    productImages: ['../../secret.jpg'],
  };
  const decision = checkProductionPlan(bad, { runId: 'paths-test' });
  assert.strictEqual(decision.allowed, false);
  assert.ok(decision.errors.some((e) => e.rule === 'R-005'), 'duplicate scene ids denied');
  assert.ok(decision.errors.some((e) => e.rule === 'R-010' || e.rule === 'R-011'), 'excessive duration denied');
  assert.ok(decision.errors.some((e) => e.rule === 'R-013'), 'escaping product image denied');
  console.log('ok  production policy denies malformed model-written plans before spend');
}

// 5. Mock generation uses the same reservation/settlement ledger at zero cost, so offline
//    evidence exercises the control plane rather than a separate mock-only path.
{
  const runId = 'mock-ledger-test';
  createRun(runId, {});
  process.env.RECLINER_MOCK = '1';
  const rec = await falRun('fal-ai/flux/schnell', { prompt: 'ledger test' }, { runId });
  process.env.RECLINER_MOCK = '0';
  assert.strictEqual(rec.status, 'ok');
  const state = spendState(runId);
  assert.strictEqual(state.calls, 1);
  assert.strictEqual(state.reservedUsd, 0);
  assert.ok(state.outcomes.some((o) => o.outcome === 'completed-mock'), JSON.stringify(state.outcomes));
  console.log('ok  mock generation exercises atomic spend-ledger settlement at zero cost');
}

// 5b. A policy denial after the production runner starts still terminalizes the runner and
//     hash chain instead of leaving a stale forever-running control-plane journal.
{
  const runId = 'policy-terminal-test';
  createRun(runId, {});
  writeJson(runId, 'plan.json', { title: 'bad', scenes: [] });
  writeBudgetAuthorization(runId, { source: 'test', authorized: true });
  const { default: produce } = await import('../skill/recliner/bin/commands/produce.mjs');
  await assert.rejects(() => produce([runId], { mock: true }), /production policy denied plan/);
  process.env.RECLINER_MOCK = '0';
  const runner = readJson(runId, 'runner.json');
  assert.strictEqual(runner.status, 'failed');
  const verification = verifyTraceDocument(readJson(runId, 'traces.json'), { runId, requireComplete: true });
  assert.strictEqual(verification.ok, true, verification.error);
  assert.strictEqual(readJson(runId, 'traces.json').steps.at(-1).name, 'run:failed');
  console.log('ok  production policy denial terminalizes runner evidence');
}

// 6. Cancellation reaches active child processes rather than waiting for them to finish.
{
  let stop = false;
  const started = Date.now();
  setTimeout(() => { stop = true; }, 150);
  await assert.rejects(
    sh('sleep', ['5'], { shouldStop: () => stop, timeoutMs: 10000 }),
    (err) => err.cancelled === true && /cancelled by kill switch/.test(err.message),
  );
  assert.ok(Date.now() - started < 2000, `cancellation took too long: ${Date.now() - started}ms`);
  console.log('ok  shouldStop kills an in-flight child process promptly');
}

// 6a. End-to-end production cancellation: STOP during mock generation terminalizes the
//     deterministic runner exactly once, after cancellation evidence, with a matched anchor.
{
  const runId = 'produce-cancel-test';
  createRun(runId, {});
  writeBudgetAuthorization(runId, { source: 'test', authorized: true });
  writeJson(runId, 'config.json', { effort: 1, scenes: 2, clipSeconds: 5, clipRetries: 0, finalRetries: 0, compositor: 'ffmpeg', audio: false });
  writeJson(runId, 'plan.json', {
    title: 'cancel test', durationSeconds: 10, aspectRatio: '9:16',
    scenes: [
      { id: 's1', durationSeconds: 5, prompt: 'first scene', keyframePrompt: 'first still' },
      { id: 's2', durationSeconds: 5, prompt: 'second scene', keyframePrompt: 'second still' },
    ],
  });
  process.env.RECLINER_MOCK = '1';
  const { default: produce } = await import('../skill/recliner/bin/commands/produce.mjs');
  const production = produce([runId], {});
  await new Promise((resolve) => setTimeout(resolve, 40));
  markStopped(runId, { source: 'cancel-integration-test' });
  await assert.rejects(production, /cancelled|kill switch/i);
  process.env.RECLINER_MOCK = '0';
  const runner = readJson(runId, 'runner.json');
  assert.strictEqual(runner.status, 'cancelled');
  const traces = readJson(runId, 'traces.json');
  assert.strictEqual(traces.steps.at(-1).name, 'run:stopped', `terminal event was not last: ${traces.steps.slice(-5).map((x) => x.name).join(',')}`);
  assert.strictEqual(traces.steps.filter((x) => x.name === 'run:stopped').length, 1, 'terminal cancellation event duplicated');
  const verification = verifyTraceDocument(traces, { runId, requireComplete: true });
  assert.strictEqual(verification.ok, true, verification.error);
  assert.strictEqual(compareAnchor(runId, verification).matched, true, 'cancelled terminal head not anchored');
  console.log('ok  end-to-end production cancellation terminalizes once with an anchored tail');
}

// 6b. Queue submission itself is not retried: fal has no idempotency key, so an ambiguous
//     transport failure must produce exactly one POST and a conservative outcome-unknown record.
{
  const runId = 'unknown-submit-test';
  createRun(runId, {});
  writeBudgetAuthorization(runId, { source: 'test', authorized: true });
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.FAL_KEY;
  const oldCap = process.env.RECLINER_MAX_RUN_COST;
  process.env.FAL_KEY = ['control-plane', 'test-key'].join('-');
  process.env.RECLINER_MAX_RUN_COST = '5';
  let posts = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/billing/user_balance')) return new Response('100', { status: 200 });
    if (String(url).startsWith('https://queue.fal.run/')) { posts++; throw new TypeError('fetch failed: simulated ambiguous submit'); }
    throw new Error(`unexpected test fetch ${url}`);
  };
  try {
    const rec = await falRun('fal-ai/vidu/q3/text-to-video/turbo', { prompt: 'x', duration: 5 }, { runId });
    assert.strictEqual(posts, 1, 'ambiguous submit must not be retried');
    assert.strictEqual(rec.submitOutcomeUnknown, true);
    assert.strictEqual(rec.spendOutcome, 'submit-outcome-unknown');
    const ledger = spendState(runId);
    assert.strictEqual(ledger.outcomes.at(-1).outcome, 'submit-outcome-unknown');
    assert.ok(ledger.estimatedUsd > 0, 'unknown submit outcome is conservatively counted');
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.FAL_KEY; else process.env.FAL_KEY = oldKey;
    if (oldCap === undefined) delete process.env.RECLINER_MAX_RUN_COST; else process.env.RECLINER_MAX_RUN_COST = oldCap;
  }
  console.log('ok  ambiguous paid submit is counted once and never retried without an idempotency key');
}

// 6c. The balance floor is projected before submit: a call whose conservative estimate would
//     cross the floor is refused before any queue POST reaches fal.
{
  const runId = 'floor-projection-test';
  createRun(runId, {});
  writeBudgetAuthorization(runId, { source: 'test', authorized: true });
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.FAL_KEY;
  const oldFloor = process.env.RECLINER_MIN_BALANCE;
  const oldCap = process.env.RECLINER_MAX_RUN_COST;
  process.env.FAL_KEY = ['control-plane', 'test-key'].join('-');
  process.env.RECLINER_MIN_BALANCE = '10';
  process.env.RECLINER_MAX_RUN_COST = '5';
  let posts = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/billing/user_balance')) return new Response('10.005', { status: 200 });
    if (String(url).startsWith('https://queue.fal.run/')) { posts++; return new Response('{}', { status: 200 }); }
    throw new Error(`unexpected test fetch ${url}`);
  };
  try {
    const rec = await falRun('fal-ai/flux/schnell', { prompt: 'x' }, { runId });
    assert.strictEqual(posts, 0, 'a floor-crossing estimate must not be submitted');
    assert.strictEqual(rec.status, 'failed');
    assert.ok(/floor/.test(rec.error), rec.error);
    assert.strictEqual(rec.spendOutcome, 'released-before-submit');
    assert.strictEqual(spendState(runId).estimatedUsd, 0);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.FAL_KEY; else process.env.FAL_KEY = oldKey;
    if (oldFloor === undefined) delete process.env.RECLINER_MIN_BALANCE; else process.env.RECLINER_MIN_BALANCE = oldFloor;
    if (oldCap === undefined) delete process.env.RECLINER_MAX_RUN_COST; else process.env.RECLINER_MAX_RUN_COST = oldCap;
  }
  console.log('ok  projected balance floor refuses floor-crossing paid calls before submission');
}

// 6d. Disabling the optional per-run ceiling must not disable the audit ledger or the
//     in-flight reservations used by the account-floor check.
{
  const runId = 'ledger-without-cap-test';
  createRun(runId, {});
  const oldCap = process.env.RECLINER_MAX_RUN_COST;
  process.env.RECLINER_MAX_RUN_COST = '0';
  try {
    const reservation = reserveSpend(runId, 'fal-ai/test', 0.5);
    assert.ok(reservation?.id, 'cap=0 must still create an auditable in-flight reservation');
    settleSpend(runId, reservation.id, { endpoint: 'fal-ai/test', status: 'ok', cost: 0.5 }, 'completed');
    const ledger = spendState(runId);
    assert.strictEqual(ledger.capUsd, 0);
    assert.strictEqual(ledger.estimatedUsd, 0.5);
    assert.strictEqual(ledger.outcomes.at(-1).outcome, 'completed');
  } finally {
    if (oldCap === undefined) delete process.env.RECLINER_MAX_RUN_COST; else process.env.RECLINER_MAX_RUN_COST = oldCap;
  }
  console.log('ok  disabling the cost ceiling still preserves spend reservations and audit outcomes');
}

// 7. markStopped is idempotent as evidence as well as state: repeated calls do not duplicate
//    the terminal audit event. While a deterministic runner is active it also defers the
//    terminal event so later cancellation evidence cannot invalidate the chain tail.
{
  const runId = 'stop-test';
  createRun(runId, {});
  markStopped(runId, { source: 'test' });
  markStopped(runId, { source: 'test-again' });
  const traces = readJson(runId, 'traces.json');
  assert.strictEqual(traces.steps.filter((s) => s.name === 'run:stopped').length, 1);

  const activeId = 'stop-active-runner-test';
  createRun(activeId, {});
  appendTrace(activeId, { name: 'runner:step-start', stage: 'clips' });
  const { writeJson } = await import('../skill/recliner/lib/store.mjs');
  writeJson(activeId, 'runner.json', { version: 1, status: 'running', steps: {}, events: [] });
  const stop = markStopped(activeId, { source: 'test-active-runner' });
  const activeTraces = readJson(activeId, 'traces.json');
  assert.strictEqual(activeTraces.steps.some((s) => s.name === 'run:stopped'), false, 'active runner owns the terminal cancellation event');
  assert.ok(stop.anchorError, 'no incomplete premature head is anchored');
  console.log('ok  kill-switch terminal evidence is idempotent and deferred while a runner is active');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('control plane tests passed');
