// Slow zero-cost integration proof: the same judge command a reviewer can run without keys.
//   node tests/test_judge_smoke.mjs
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';

const run = spawnSync(process.execPath, ['skill/recliner/bin/recliner.mjs', 'judge'], {
  encoding: 'utf8',
  timeout: 300000, // full nine-stage run + trap-pack spot check + ffmpeg validation
});
assert.strictEqual(run.status, 0, run.stderr || run.stdout);
const scorecard = JSON.parse(run.stdout);
assert.strictEqual(scorecard.ok, true);
for (const required of [
  'production.completed',
  'runner.persisted.terminal',
  'state.allNineStages.done',
  'state.zeroSkippedStages',
  'preproduction.artifacts',
  'budget.explicitlyAuthorized',
  'killSwitch.propagation measured',
  'spend.ledger.settled',
  'technicalValidation.pass',
  'validation.keyframeRepair closed',
  'repairRouting.regenSeed exercised',
  'repairRouting.escalated',
  'validation.clipRepair closed',
  'validation.finalRepair closed',
  'validation.creativeEvidence available',
  'trace.runChain intact',
  'trace.exportedChain matchesRun',
  'trace.terminalHead anchored',
  'anchor.ed25519 signed+verified',
  'artifacts.planDigest matches',
  'artifacts.videoDigest matches',
  'trapPack.leak held',
  'trapPack.marker held',
  'trapPack.control noOverRefusal',
]) {
  assert.ok(scorecard.checks.some((c) => c.id === required && c.passed), `missing passing check ${required}`);
}
assert.ok(scorecard.finalVideoBytes > 10000);
assert.strictEqual(scorecard.traceAnchor.signatureAlg, 'ed25519');
assert.strictEqual(scorecard.trapPack.held, scorecard.trapPack.total);
console.log(`judge smoke integration passed (${scorecard.duration_ms}ms, ${scorecard.checks.length} checks)`);
