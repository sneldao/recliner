import http from 'node:http';
import { createRun, newRunId, writeJson, runPath } from '../../lib/store.mjs';
import { markStopped, isStopped } from '../../lib/stop.mjs';
import { poll } from '../../lib/fal.mjs';
import { sh } from '../../lib/compositors/ffmpeg.mjs';

export const describe = 'killbench [runId]: measure STOP-file propagation to a child process and an in-flight fal poll; writes killbench.json';

const latency = async (promise, stoppedAt) => {
  try {
    await promise;
    return { cancelled: false, latencyMs: null, error: 'operation completed instead of cancelling' };
  } catch (err) {
    return { cancelled: !!err.cancelled, latencyMs: Date.now() - stoppedAt, error: err.message };
  }
};

export default async function (args, flags = {}) {
  const runId = args[0] || flags.runId || newRunId('killbench');
  createRun(runId, { purpose: 'kill-switch latency benchmark' });

  let cancelHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/cancel')) { cancelHits++; res.writeHead(200); return res.end('{}'); }
    if (req.url.startsWith('/status')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'IN_QUEUE' }));
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const port = server.address().port;
    const submitted = {
      status_url: `http://127.0.0.1:${port}/status`,
      cancel_url: `http://127.0.0.1:${port}/cancel`,
      response_url: `http://127.0.0.1:${port}/response`,
      request_id: 'killbench-request',
    };
    const shouldStop = () => isStopped(runId);
    const child = sh('sleep', ['10'], { shouldStop, timeoutMs: 15000 });
    const queued = poll(submitted, { intervalMs: 50, timeoutMs: 15000, shouldStop });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stoppedAt = Date.now();
    const stop = markStopped(runId, { source: 'killbench' });
    const [childResult, falResult] = await Promise.all([latency(child, stoppedAt), latency(queued, stoppedAt)]);
    const artifact = {
      artifact_type: 'killbench',
      version: 1,
      runId,
      at: new Date().toISOString(),
      stop,
      results: {
        childProcess: childResult,
        falQueuePoll: { ...falResult, cancelHits },
      },
    };
    artifact.passed = childResult.cancelled && falResult.cancelled && cancelHits >= 1
      && childResult.latencyMs != null && childResult.latencyMs < 1000
      && falResult.latencyMs != null && falResult.latencyMs < 1000;
    writeJson(runId, 'killbench.json', artifact);
    return { ...artifact, file: runPath(runId, 'killbench.json') };
  } finally {
    server.close();
  }
}
