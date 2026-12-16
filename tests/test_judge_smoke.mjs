// Slow zero-cost integration proof: the same judge command a reviewer can run without keys.
//   node tests/test_judge_smoke.mjs
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';

const run = spawnSync(process.execPath, ['skill/recliner/bin/recliner.mjs', 'judge'], {
  encoding: 'utf8',
  timeout: 240000, // ffmpeg validation is CPU-sensitive on shared machines
});
assert.strictEqual(run.status, 0, run.stderr || run.stdout);
const scorecard = JSON.parse(run.stdout);
assert.strictEqual(scorecard.ok, true);
for (const required of [
  'production.completed',
  'runner.persisted.terminal',
  'budget.explicitlyAuthorized',
  'killSwitch.propagation measured',
  'spend.ledger.settled',
  'technicalValidation.pass',
  'validation.keyframeRepair closed',
  'validation.clipRepair closed',
  'validation.finalRepair closed',
  'validation.creativeEvidence available',
  'trace.runChain intact',
  'trace.exportedChain matchesRun',
  'trace.terminalHead anchored',
]) {
  assert.ok(scorecard.checks.some((c) => c.id === required && c.passed), `missing passing check ${required}`);
}
assert.ok(scorecard.finalVideoBytes > 10000);
console.log(`judge smoke integration passed (${scorecard.duration_ms}ms, ${scorecard.checks.length} checks)`);
