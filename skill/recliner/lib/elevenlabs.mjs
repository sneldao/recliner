// Direct ElevenLabs API client — music composition, text-to-speech and sound effects without
// the fal hop. Why direct exists alongside the fal-hosted endpoints: sponsor-grade provenance,
// and a much wider model range than fal exposes — expressive v3/v4 voices with audio-tag delivery,
// music_v2_5 composition plans that follow the film's arc chunk by chunk, and text-to-sound-v3
// foley. A run whose sound is made through the ElevenLabs API itself can prove significant use
// with account-level evidence, not just model output. When ELEVENLABS_API_KEY is absent everything
// falls back to the fal-hosted models, which are the same base models either way.
//
// Mirrors the falRun() record shape so audio.mjs can route transparently:
//   { endpoint, arguments, status, url, cost, costEstimated, duration_ms, error, provider }
// One difference: the API returns audio bytes, not a URL — writeFile() persists them and the
// record carries file instead of url.
//
// Mock mode is absolute here exactly as in fal.mjs: RECLINER_MOCK means no paid call ever leaves
// the machine — fixtures are copied from examples/mock-assets and records carry mock: true.
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv } from './env.mjs';

const API = 'https://api.elevenlabs.io';
const MOCK_ASSETS = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'examples', 'mock-assets');

export const EL_MUSIC_MODEL = 'music_v2_5';
// Expressive ladder for voiceover, best first. v3 takes audio tags ([whispers], [sighs],
// emphasis breaks) and is built for dramatic delivery; multilingual_v2 is the stable long-form
// fallback; turbo_v2_5 is what fal hosts, kept as the last direct resort before the fal hop.
// ELEVENLABS_TTS_MODEL overrides the head of the ladder (e.g. eleven_v4).
export const EL_TTS_LADDER = ['eleven_v3', 'eleven_multilingual_v2', 'eleven_turbo_v2_5'];
export const EL_SFX_MODEL = 'eleven_text_to_sound_v3';

// Friendly names used in plans map onto stock voice ids; a raw 20-char id passes through unchanged.
export const VOICES = {
  rachel: '21m00Tcm4TlvDq8ikWAM',
  domi: 'AZnzlk1XvdvUeBnXmlld',
  bella: 'EXAVITQu4vr4xnSDxMaL',
  adam: 'pNInz6obpgDQGcFmaJgB',
  charlie: 'IKne3meq5aSn9XLyUdCD',
  river: 'SAz9YHcvj6GT2YYXdXww',
};
export const voiceId = (name) => {
  const v = String(name || 'rachel').trim();
  if (/^[a-zA-Z0-9]{20,}$/.test(v)) return v;
  return VOICES[v.toLowerCase()] || VOICES.rachel;
};

export function elevenKey() {
  loadEnv();
  return process.env.ELEVENLABS_API_KEY || null;
}
export function elevenEnabled() {
  return !!elevenKey();
}
function isMock() {
  loadEnv();
  const v = process.env.RECLINER_MOCK;
  return v != null && v !== '' && v !== '0' && v.toLowerCase?.() !== 'false';
}

// Cost estimates in USD, rounded up, same philosophy as fal.mjs. Published usage-based rates
// (elevenlabs.io/pricing/api, Dec 2026): v3/v4/multilingual TTS $0.08 per 1k chars, turbo/flash
// $0.04 per 1k chars, music $0.15 per minute. Sound effects have no published dollar rate —
// 40 credits per second on plan credits — so they convert at a deliberately conservative
// $0.0003 per credit. Every record labels these as estimates either way.
export function estimateElevenCost(kind, args = {}) {
  if (kind === 'music') return Math.ceil(0.15 * ((args.music_length_ms || 30000) / 60000) * 100) / 100;
  if (kind === 'tts') {
    const model = args.model_id || EL_TTS_LADDER[0];
    const rate = /turbo|flash|conversational/.test(model) ? 0.04 : 0.08;
    return Math.max(0.01, Math.ceil((String(args.text || '').length / 1000) * rate * 100) / 100);
  }
  if (kind === 'sfx') {
    const secs = args.duration_seconds || 3;
    return Math.max(0.02, Math.ceil(secs * 40 * 0.0003 * 100) / 100);
  }
  return null;
}

function mockRec(endpoint, args, kind) {
  const fixture = kind === 'music' ? 'music.mp3' : 'voiceover.mp3';
  return {
    endpoint, arguments: args, status: 'ok', url: `mock://${fixture}`,
    cost: 0, costEstimated: 0, duration_ms: null, error: null, provider: 'elevenlabs', mock: true,
  };
}

async function post(pathname, body, { timeoutMs = 120000, query = '' } = {}) {
  const key = elevenKey();
  const res = await fetch(`${API}${pathname}${query}`, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let detail = text.slice(0, 300);
    try { const j = JSON.parse(text); detail = j.detail?.message || j.detail || detail; } catch {}
    const err = new Error(`elevenlabs ${pathname} -> ${res.status}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    err.status = res.status;
    // Auth/quota failures must stop all audio immediately, exactly like fal's stop errors.
    // A 403 about one tier-gated feature is not account-wide — the ladder may still have a
    // rung this plan allows — so only quota/authorization exhaustion stops everything.
    err.stop = res.status === 401 || (res.status === 403 && !/only available|not allowed|requires/i.test(typeof detail === 'string' ? detail : ''));
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
}

async function get(pathname, { timeoutMs = 30000 } = {}) {
  const key = elevenKey();
  const res = await fetch(`${API}${pathname}`, {
    headers: { 'xi-api-key': key, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`elevenlabs ${pathname} -> ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// ----------------------------------------------------------------------------- music

// Builds a music_v2_5 composition plan whose chunks follow the film's arc. The planner's
// musicPrompt already names genre, instruments and an energy curve in prose; this turns that
// curve into structure the model actually enforces (v2/v2_5 always honour section durations).
// Chunk boundaries snap to scene starts so the music turns with the edit, in three acts:
// intro (sparse) -> build (layering) -> peak (full) -> a short stripped outro under the end card.
export function buildCompositionPlan({ totalMs, musicPrompt = '', scenes = [] }) {
  const total = Math.max(9000, Math.min(300000, Math.round(totalMs)));
  // Scene durations in ms, in order; fall back to an even split when the plan carries none.
  const sceneMs = scenes.map((s) => Math.round((s.duration || s.seconds || 0) * 1000)).filter((n) => n >= 1000);
  const base = musicPrompt.split(/[;.]/)[0] || musicPrompt; // genre/bpm/instruments live in the first clause
  const globalStyles = base.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 6);
  if (!/instrumental/i.test(base)) globalStyles.push('instrumental');
  globalStyles.push('great production quality');

  // Act boundaries as fractions of the total: intro ~18%, build to ~62%, peak to ~88%, outro rest.
  const bounds = [0, 0.18, 0.62, 0.88, 1].map((f) => Math.round(f * total));
  // Snap the two inner boundaries to the nearest scene edge when scenes are known.
  if (sceneMs.length >= 3) {
    const edges = [];
    let acc = 0;
    for (const ms of sceneMs) { acc += ms; edges.push(acc); }
    const scale = total / acc;
    const snapTo = (target) => {
      let best = target;
      let bestDist = Infinity;
      for (const e of edges.slice(0, -1).map((x) => Math.round(x * scale))) {
        if (Math.abs(e - target) < bestDist && e > 3000 && total - e > 3000) { best = e; bestDist = Math.abs(e - target); }
      }
      return best;
    };
    bounds[1] = snapTo(bounds[1]);
    bounds[3] = snapTo(bounds[3]);
    bounds[2] = snapTo(bounds[2]);
    // keep ordering strict after snapping
    if (bounds[2] <= bounds[1]) bounds[2] = Math.min(total - 6000, bounds[1] + 3000);
    if (bounds[3] <= bounds[2]) bounds[3] = Math.min(total - 3000, bounds[2] + 3000);
  }
  const acts = [
    { name: 'intro', extra: ['sparse', 'minimal arrangement', 'quiet intensity', 'restrained'] },
    { name: 'build', extra: ['building', 'layered', 'growing momentum', 'warming'] },
    { name: 'peak', extra: ['full arrangement', 'emotional peak', 'rich', 'resonant'] },
    { name: 'outro', extra: ['stripped back', 'quiet resolution', 'tender', 'spacious'] },
  ];
  const chunks = [];
  for (let i = 0; i < 4; i++) {
    const dur = bounds[i + 1] - bounds[i];
    if (dur < 3000) continue;
    chunks.push({
      text: `[${acts[i].name}]`,
      duration_ms: dur,
      positive_styles: [...globalStyles, ...acts[i].extra].slice(0, 9),
      negative_styles: ['vocals', 'lyrics', 'harsh distortion', 'aggressive drums'],
    });
  }
  if (chunks.length < 2) return null; // too short to structure — the plain prompt path is better
  return { chunks };
}

// Compose music. args: { prompt, music_length_ms, force_instrumental, compositionPlan, seed } —
// the plain shape matches the fal-hosted endpoint so audio.mjs does not branch on provider.
// When args.compositionPlan is present it is sent instead of the prompt (the API forbids both).
export async function composeMusic(args) {
  const endpoint = 'elevenlabs/music/v2.5';
  if (isMock()) return mockRec(endpoint, args, 'music');
  if (!elevenKey()) return { endpoint, arguments: args, status: 'failed', error: 'ELEVENLABS_API_KEY is not set', duration_ms: 0, provider: 'elevenlabs' };
  const startedAt = Date.now();
  const usePlan = args.compositionPlan && Array.isArray(args.compositionPlan.chunks) && args.compositionPlan.chunks.length >= 2;
  const body = usePlan
    ? { composition_plan: args.compositionPlan, model_id: EL_MUSIC_MODEL }
    : {
        prompt: args.prompt,
        music_length_ms: args.music_length_ms,
        force_instrumental: args.force_instrumental !== false,
        model_id: EL_MUSIC_MODEL,
      };
  if (args.seed != null && !usePlan) body.seed = args.seed; // seeds pair with prompts, not plans
  const est = estimateElevenCost('music', args);
  try {
    // v2 models default to mp3_48000_192; asking explicitly keeps the mix input consistent.
    const audio = await post('/v1/music', body, { timeoutMs: 4 * 60000 });
    return {
      endpoint, arguments: args, status: 'ok', audio,
      cost: est, costEstimated: est,
      duration_ms: Date.now() - startedAt, error: null, provider: 'elevenlabs',
    };
  } catch (err) {
    // A malformed/unsupported composition plan must not kill the music: retry once on the plain
    // prompt before audio.mjs even considers the fal fallback.
    if (usePlan && err.status === 422) {
      try {
        const audio = await post('/v1/music', {
          prompt: args.prompt, music_length_ms: args.music_length_ms,
          force_instrumental: args.force_instrumental !== false, model_id: EL_MUSIC_MODEL,
        }, { timeoutMs: 4 * 60000 });
        return {
          endpoint, arguments: args, status: 'ok', audio, note: 'composition plan rejected (422); plain prompt used',
          cost: est, costEstimated: est, duration_ms: Date.now() - startedAt, error: null, provider: 'elevenlabs',
        };
      } catch (err2) {
        return { endpoint, arguments: args, status: 'failed', error: err2.message, stop: !!err2.stop, duration_ms: Date.now() - startedAt, provider: 'elevenlabs' };
      }
    }
    return { endpoint, arguments: args, status: 'failed', error: err.message, stop: !!err.stop, duration_ms: Date.now() - startedAt, provider: 'elevenlabs' };
  }
}

// ----------------------------------------------------------------------------- tts

// Voice settings for a dramatic read: lowish stability opens the emotional range, a touch of
// style exaggeration, natural pace. args.voiceSettings overrides any key (e.g. per-plan).
const DRAMA_SETTINGS = { stability: 0.35, similarity_boost: 0.75, style: 0.35, speed: 1.0, use_speaker_boost: true };

// Text to speech. args: { text, voice, model, voiceSettings, seed } — voice may be a friendly
// name or a raw voice id. Walks the expressive ladder on model-level failures (a tier-gated or
// retired model answers 4xx without spending credits, so the retry is never a duplicate).
export async function textToSpeech(args) {
  const endpoint = 'elevenlabs/tts/expressive';
  if (isMock()) return mockRec(endpoint, args, 'tts');
  if (!elevenKey()) return { endpoint, arguments: args, status: 'failed', error: 'ELEVENLABS_API_KEY is not set', duration_ms: 0, provider: 'elevenlabs' };
  const startedAt = Date.now();
  const preferred = args.model || process.env.ELEVENLABS_TTS_MODEL || null;
  const ladder = [...new Set([preferred, ...EL_TTS_LADDER].filter(Boolean))];
  const settings = { ...DRAMA_SETTINGS, ...(args.voiceSettings || {}) };
  const est = estimateElevenCost('tts', { ...args, model_id: ladder[0] });
  let lastErr = null;
  for (const model of ladder) {
    const body = {
      text: args.text,
      model_id: model,
      voice_settings: settings,
    };
    if (args.seed != null) body.seed = args.seed;
    try {
      const audio = await post(`/v1/text-to-speech/${voiceId(args.voice)}`, body, { timeoutMs: 90000 });
      return {
        endpoint, arguments: { ...args, model_id: model }, status: 'ok', audio,
        cost: estimateElevenCost('tts', { ...args, model_id: model }), costEstimated: est,
        duration_ms: Date.now() - startedAt, error: null, provider: 'elevenlabs',
      };
    } catch (err) {
      lastErr = err;
      // Quota and auth failures mean no ladder rung will help — same key, same account.
      // Other 4xx rejections happen before generation, so walking down costs nothing.
      if (err.stop) break;
    }
  }
  return { endpoint, arguments: args, status: 'failed', error: lastErr?.message || 'all direct TTS models failed', stop: !!lastErr?.stop, duration_ms: Date.now() - startedAt, provider: 'elevenlabs' };
}

// ----------------------------------------------------------------------------- sound effects

// Text-to-sound. args: { text, duration_seconds, prompt_influence, loop } — cinematic foley for
// key moments (the scan click, paper tearing, room tone). Cost is per-second when duration is set.
export async function soundEffect(args) {
  const endpoint = 'elevenlabs/sfx/v3';
  if (isMock()) return mockRec(endpoint, args, 'sfx');
  if (!elevenKey()) return { endpoint, arguments: args, status: 'failed', error: 'ELEVENLABS_API_KEY is not set', duration_ms: 0, provider: 'elevenlabs' };
  const startedAt = Date.now();
  const body = {
    text: args.text,
    model_id: EL_SFX_MODEL,
  };
  if (args.duration_seconds != null) body.duration_seconds = Math.max(0.5, Math.min(30, args.duration_seconds));
  if (args.prompt_influence != null) body.prompt_influence = args.prompt_influence;
  if (args.loop) body.loop = true;
  const est = estimateElevenCost('sfx', args);
  try {
    const audio = await post('/v1/sound-generation', body, { timeoutMs: 90000 });
    return {
      endpoint, arguments: args, status: 'ok', audio,
      cost: est, costEstimated: est,
      duration_ms: Date.now() - startedAt, error: null, provider: 'elevenlabs',
    };
  } catch (err) {
    return { endpoint, arguments: args, status: 'failed', error: err.message, stop: !!err.stop, duration_ms: Date.now() - startedAt, provider: 'elevenlabs' };
  }
}

// ----------------------------------------------------------------------------- voices

// Lists the voices visible to this key (stock + library additions) for casting. Read-only,
// free. Returns [{ voice_id, name, labels }] or [] on any failure — casting is best-effort,
// never a run blocker.
export async function listVoices() {
  if (isMock()) return Object.entries(VOICES).map(([name, voice_id]) => ({ voice_id, name, labels: {} }));
  if (!elevenKey()) return [];
  try {
    const data = await get('/v1/voices');
    return (data.voices || []).map((v) => ({ voice_id: v.voice_id, name: v.name, labels: v.labels || {}, description: v.description || null }));
  } catch {
    return [];
  }
}
