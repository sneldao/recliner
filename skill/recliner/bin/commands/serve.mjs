import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runsDir, runDir, readJson, createRun, newRunId } from '../../lib/store.mjs';
import { PRESETS, VIDEO_MODEL_OPTIONS, submitBrief, writeKeys } from '../../lib/effort.mjs';
import { loadEnv } from '../../lib/env.mjs';
import { loadModeCatalog, loadObjectiveCatalog, ASSURANCE_MODES } from '../../lib/modes.mjs';
import { isStopped, markStopped } from '../../lib/stop.mjs';
import { spendState, maxRunCost } from '../../lib/spend.mjs';
import { safeJoinOrNull } from '../../lib/paths.mjs';

export const describe = 'serve [--port 4600]: serve the Brief, Steps and Result pages and the API on 127.0.0.1';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8' };
const RUN_ID = /^[A-Za-z0-9._-]+$/;

function send(res, code, body, headers = {}) {
  const json = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(code, { 'Content-Type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}

// Static file with Range support (Safari will not play video without 206 responses).
function sendFile(req, res, file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return send(res, 404, 'Not found'); }
  if (!stat.isFile()) return send(res, 404, 'Not found');
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Last-Modified': stat.mtime.toUTCString() };
  const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range.trim());
  if (req.headers.range && !range) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
  if (range) {
    let start = range[1] === '' ? stat.size - Number(range[2]) : Number(range[1]);
    let end = range[1] === '' || range[2] === '' ? stat.size - 1 : Math.min(Number(range[2]), stat.size - 1);
    if (start < 0) start = 0;
    if (start > end || start >= stat.size) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...base, 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// Resolve a path under root, refusing traversal and symlinks that escape it.
const safeJoin = safeJoinOrNull;

// Mutating endpoints require a custom header. A cross-site browser form/fetch cannot add
// one without a CORS preflight (which this server never grants), so merely visiting a hostile
// page cannot submit a brief, write keys or stop runs through the loopback UI. Local scripts
// can still set the header; the boundary here is browser CSRF, not a malicious local process.
const LOCAL_WRITE_HEADER = 'x-recliner-local-write';
function assertLocalWrite(req) {
  if (req.headers[LOCAL_WRITE_HEADER] !== '1') throw Object.assign(new Error('local write header missing'), { code: 403 });
}

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > limit) { reject(Object.assign(new Error('Body too large'), { code: 413 })); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { code: 400 })); } });
    req.on('error', reject);
  });
}


const slugify = (s) => String(s || '').toLowerCase().replace(/\.md$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'untitled';

function compareGroups() {
  const groups = new Map();
  for (const item of listRuns()) {
    const brief = item.brief || {};
    const key = slugify(brief.file ? path.basename(String(brief.file)) : brief.promote || item.runId.replace(/^\d{8}-\d{6}-/, ''));
    const plan = readJson(item.runId, 'plan.json', null);
    const result = readJson(item.runId, 'result.json', null);
    const modeContext = readJson(item.runId, 'mode_context.json', null);
    const selected = result?.results?.find((r) => r.id === result.selectedId) || null;
    if (!groups.has(key)) groups.set(key, { key, title: brief.promote || key, runs: [] });
    groups.get(key).runs.push({
      runId: item.runId,
      status: item.state?.status || null,
      updatedAt: item.state?.updatedAt || null,
      promote: brief.promote || null,
      audienceObjective: plan?.audienceObjective || modeContext?.audienceObjective?.id || null,
      creativeMode: plan?.creativeMode || modeContext?.creativeMode?.id || null,
      assuranceMode: plan?.assuranceMode || modeContext?.assuranceMode?.id || null,
      goalTitle: plan?.title || null,
      creativeThesis: plan?.creativeThesis || null,
      score: selected?.validation?.score ?? null,
      passed: selected?.validation?.passed ?? null,
      file: selected?.file || null,
      thumbnail: selected?.thumbnail || null,
      durationSeconds: selected?.durationSeconds ?? null,
    });
  }
  return [...groups.values()].map((g) => ({ ...g, runs: g.runs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))) }))
    .sort((a, b) => (b.runs.length - a.runs.length) || a.key.localeCompare(b.key));
}

function listRuns() {
  let ids = [];
  try { ids = fs.readdirSync(runsDir()).filter((d) => fs.existsSync(path.join(runsDir(), d, 'state.json'))); } catch {}
  return ids.sort().reverse().map((id) => {
    const full = readJson(id, 'result.json');
    const results = full?.results?.map((r) => ({ id: r.id, file: r.file, thumbnail: r.thumbnail, durationSeconds: r.durationSeconds, validation: r.validation ? { score: r.validation.score, passed: r.validation.passed } : null })) || [];
    return { runId: id, state: readJson(id, 'state.json'), brief: readJson(id, 'brief.json'), result: full ? { selectedId: full.selectedId, results } : null, stopped: isStopped(id), spend: { ...spendState(id), capUsd: maxRunCost() } };
  });
}

// fal status for the Brief page and header: lib/fal.mjs checkAccount() (free balance check), the same
// check `recliner preflight` runs. The floor is the one fal.mjs enforces (RECLINER_MIN_BALANCE, via
// minBalance()/checkAccount().floor); this server never defines its own. Cached for 60 s. Never returns the key.
let preflightCache = null;
async function preflight(fresh) {
  if (!fresh && preflightCache && Date.now() - preflightCache.at < 60000) return preflightCache.value;
  loadEnv();
  const fal = await import('../../lib/fal.mjs').catch(() => ({}));
  let floor = typeof fal.minBalance === 'function' ? fal.minBalance() : null;
  const present = !!process.env.FAL_KEY;
  let value = { key: present ? 'present' : 'missing', status: present ? 'present' : 'missing', reason: present ? 'Key present (not checked with fal)' : 'FAL_KEY is not set', balance: null, floor, low: false };
  if (present) {
    try {
      const check = fal.checkAccount || fal.preflight;
      if (typeof check === 'function') {
        const r = await Promise.race([check(), new Promise((_, rej) => setTimeout(() => rej(new Error('fal did not answer in 15 s')), 15000))]);
        const ok = r === true || r?.ok === true;
        const balance = Number.isFinite(r?.balance) ? r.balance : null;
        if (Number.isFinite(r?.floor)) floor = r.floor;
        const low = balance != null && !!floor && balance <= floor;
        if (r?.mock) {
          value = { key: present ? 'present' : 'missing', status: 'mock', reason: r.reason || 'mock mode', balance: null, floor: 0, headroom: null, low: false, mock: true };
        } else {
          value = { key: 'present', status: ok ? 'accepted' : low ? 'low' : 'rejected', reason: ok ? 'fal accepted the key' : String(r?.reason || r?.error || 'fal rejected the key'), balance, floor, headroom: Number.isFinite(r?.headroom) ? r.headroom : null, low };
        }
      }
    } catch (err) {
      value = { ...value, status: 'rejected', reason: String(err.message || err) };
    }
  }
  if (process.env.FAL_KEY) value.reason = value.reason.split(process.env.FAL_KEY).join('[key]');
  preflightCache = { at: Date.now(), value };
  return value;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  try {
    if (p === '/api/runs' && req.method === 'GET') return send(res, 200, { runs: listRuns() });
    if (p === '/api/compare' && req.method === 'GET') return send(res, 200, { groups: compareGroups() });
    if (p === '/api/runs' && req.method === 'POST') {
      assertLocalWrite(req);
      const body = await readBody(req);
      const runId = newRunId(body.slug || 'run');
      createRun(runId, body.prefill || {});
      return send(res, 201, { runId });
    }
    if (p === '/api/effort' && req.method === 'GET') return send(res, 200, {
      presets: PRESETS,
      videoModels: VIDEO_MODEL_OPTIONS,
      audienceObjectives: loadObjectiveCatalog().map((o) => ({ id: o.id, label: o.label })),
      creativeModes: loadModeCatalog().map((m) => ({ id: m.id, label: m.label, oneLine: m.oneLine })),
      assuranceModes: ASSURANCE_MODES,
      maxRunCost: maxRunCost(),
    });
    if (p === '/api/keys' && req.method === 'GET') {
      // Presence only; key values are never sent to the page.
      loadEnv();
      return send(res, 200, { fal: !!process.env.FAL_KEY, jev: !!process.env.JEV_API_KEY });
    }
    if (p === '/api/preflight' && req.method === 'GET') return send(res, 200, await preflight(url.searchParams.has('fresh')));
    let m = p.match(/^\/api\/runs\/([^/]+)\/brief$/);
    if (m && req.method === 'POST') {
      assertLocalWrite(req);
      if (!RUN_ID.test(m[1])) return send(res, 400, { error: 'Bad run id' });
      const body = await readBody(req);
      const out = submitBrief(m[1], body, 'page');
      const saved = writeKeys(body.keys);
      if (saved.length) preflightCache = null;
      return send(res, 200, { ...out, keysSaved: saved });
    }
    m = p.match(/^\/api\/runs\/([^/]+)\/stop$/);
    if (m && req.method === 'POST') {
      assertLocalWrite(req);
      if (!RUN_ID.test(m[1])) return send(res, 400, { error: 'Bad run id' });
      if (!fs.existsSync(runDir(m[1]))) return send(res, 404, { error: 'No such run' });
      return send(res, 200, markStopped(m[1], { source: 'web' }));
    }
    m = p.match(/^\/api\/runs\/([^/]+)$/);
    if (m && req.method === 'GET') {
      if (!RUN_ID.test(m[1])) return send(res, 400, { error: 'Bad run id' });
      return send(res, 200, { runId: m[1], stopped: isStopped(m[1]), spend: { ...spendState(m[1]), capUsd: maxRunCost() } });
    }
    m = p.match(/^\/runs\/([^/]+)\/(.+)$/);
    if (m && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!RUN_ID.test(m[1])) return send(res, 400, 'Bad run id');
      const file = safeJoin(runDir(m[1]), m[2]);
      return file ? sendFile(req, res, file) : send(res, 403, 'Forbidden');
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const file = safeJoin(WEB, p === '/' ? 'index.html' : p.slice(1));
      return file ? sendFile(req, res, file) : send(res, 403, 'Forbidden');
    }
    return send(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    return send(res, err.code && Number.isInteger(err.code) ? err.code : 500, { error: err.message });
  }
}

export default async function (args, flags) {
  const port = Number(flags.port || process.env.RECLINER_PORT || 4600);
  const host = '127.0.0.1'; // local only, by design
  const server = http.createServer(handle);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  console.log(`Recliner serving on http://${host}:${port}  (runs: ${runsDir()})`);
  await new Promise(() => {}); // run until killed
}
