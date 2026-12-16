// Loopback UI write guard: mutating API calls must require the custom local-write header,
// so a cross-site browser request cannot submit briefs, write keys or stop runs by CSRF.
//   node tests/test_web_write_guard.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recliner-web-guard-'));
const port = await new Promise((resolve) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port;
    srv.close(() => resolve(p));
  });
});

const child = spawn(process.execPath, ['skill/recliner/bin/recliner.mjs', 'serve', '--port', String(port)], {
  cwd: path.resolve(new URL('..', import.meta.url).pathname),
  env: { ...process.env, RECLINER_ROOT: tmp, RECLINER_RUNS: path.join(tmp, 'runs') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });

try {
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try { up = (await fetch(`${base}/api/effort`)).ok; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(up, `server did not start: ${stderr}`);

  const body = JSON.stringify({ slug: 'guard-test' });
  const plain = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  assert.strictEqual(plain.status, 403, 'mutating POST without the local-write header must be refused');

  const local = await fetch(`${base}/api/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-recliner-local-write': '1' }, body });
  assert.strictEqual(local.status, 201, 'the UI\'s local-write header must still work');
  const created = await local.json();
  assert.ok(created.runId);
  console.log('web write guard test ok');
} finally {
  child.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
}
