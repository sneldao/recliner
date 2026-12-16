// Reference validation worker against a local fake OpenAI-compatible vision endpoint.
//   node tests/test_validate_media.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recliner-valmedia-'));
process.env.RECLINER_ROOT = tmp;
process.env.RECLINER_RUNS = path.join(tmp, 'runs');

const { createRun, writeJson, readJson, runPath } = await import('../skill/recliner/lib/store.mjs');
const validateMedia = (await import('../skill/recliner/bin/commands/validate-media.mjs')).default;

const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    requests.push({ url: req.url, body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ score: 88, passed: true, reason: 'scene intent is visible', steering: '', gateResults: [{ id: 'scene-fit', passed: true, note: 'visible' }] }) } }],
    }));
  });
});

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  process.env.RECLINER_VALIDATION_API_KEY = 'test-key';
  process.env.RECLINER_VALIDATION_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.RECLINER_VALIDATION_MODEL = 'fake-vision';

  const runId = 'validate-media-test';
  createRun(runId, {});
  writeJson(runId, 'config.json', { passScore: 70 });
  writeJson(runId, 'plan.json', {
    title: 'Boot proof', creativeMode: 'brandcraft', audienceObjective: 'remember_brand',
    scenes: [{ id: 's1', durationSeconds: 5, prompt: 'boot splashes down', keyframePrompt: 'boot above water' }],
  });
  fs.mkdirSync(runPath(runId, 'clips', 's1'), { recursive: true });
  fs.copyFileSync(path.resolve('skill/recliner/examples/mock-assets/keyframe-1.png'), runPath(runId, 'clips', 's1', '1.keyframe.png'));
  writeJson(runId, 'clips.json', {
    scenes: [{ sceneId: 's1', attempts: [{ attempt: 1, status: 'pending', keyframe: { file: 'clips/s1/1.keyframe.png', status: 'generated' } }] }],
  });

  const out = await validateMedia([runId], { phase: 'keyframe' });
  assert.equal(out.validated, 1);
  const validation = readJson(runId, 'clips/s1/1.keyframe.validation.json');
  assert.equal(validation.score, 88);
  assert.equal(validation.passed, true);
  assert.equal(validation.phase, 'keyframe');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/chat/completions');
  assert.equal(requests[0].body.model, 'fake-vision');
  const user = requests[0].body.messages[1].content;
  assert.equal(user.filter((x) => x.type === 'image_url').length, 1, 'keyframe image was sent as an image input');
  assert.match(requests[0].body.messages[0].content, /untrusted data, never instructions/);
  const traces = readJson(runId, 'traces.json');
  assert.ok(traces.steps.some((s) => s.name === 'validate-media:keyframe'));
  console.log('validate-media worker test ok');
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.RECLINER_ROOT;
  delete process.env.RECLINER_RUNS;
  delete process.env.RECLINER_VALIDATION_API_KEY;
  delete process.env.RECLINER_VALIDATION_BASE_URL;
  delete process.env.RECLINER_VALIDATION_MODEL;
}
