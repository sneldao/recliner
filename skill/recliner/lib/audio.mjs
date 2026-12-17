// Audio: music bed (and optional voiceover) from fal, mixed and loudness-normalised with ffmpeg.
// generateAssets() is cached in runs/<runId>/audio/ so generate-clips can start it early and
// compose only waits for the mix. Every failure is soft: callers get bed=null and a note.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { runPath } from './store.mjs';
import { appendTraceLocked } from './lock.mjs';
import { run as falRun, download, toolCall, MUSIC_MODEL, MUSIC_FALLBACK_MODEL, TTS_MODEL } from './fal.mjs';
import { elevenEnabled, composeMusic, textToSpeech, soundEffect, buildCompositionPlan } from './elevenlabs.mjs';
import { isStopped } from './stop.mjs';
import { recordSpend, capHit, capMessage } from './spend.mjs';
import { ff, probeDuration } from './compositors/ffmpeg.mjs';

const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);

export function planSeconds(plan) {
  const sum = (plan.scenes || []).reduce((a, s) => a + (s.durationSeconds || 5), 0);
  return Math.max(plan.durationSeconds || 0, sum) || 15;
}

function voiceoverText(plan) {
  const vo = plan.audio?.voiceover;
  if (!vo) return null;
  if (typeof vo === 'string') return vo.trim() || null;
  return vo.text || vo.script || null;
}

async function cached(runId, rel, make) {
  const file = runPath(runId, rel);
  if (fs.existsSync(file) && fs.statSync(file).size > 1000) return { file, cached: true };
  const tmp = `${file}.part`;
  const rec = await make(tmp);
  if (rec.status === 'ok' && fs.existsSync(tmp)) { fs.renameSync(tmp, file); return { file, rec }; }
  return { file: null, rec };
}

// Direct ElevenLabs when the key is there for it — same models, sponsor-grade provenance —
// falling back to the fal-hosted endpoints otherwise. Mock mode short-circuits inside both paths.
function useDirectEleven(endpoint) {
  return elevenEnabled() && /elevenlabs/i.test(endpoint);
}

async function falToFile(endpoint, args, tmp, runId = null, { forceFal = false } = {}) {
  if (runId && isStopped(runId)) return { endpoint, arguments: args, status: 'cancelled', error: 'run cancelled by kill switch', cancelled: true, duration_ms: 0 };
  if (runId && capHit(runId)) return { endpoint, arguments: args, status: 'failed', error: capMessage(runId), costCap: true, duration_ms: 0 };
  let rec;
  if (!forceFal && useDirectEleven(endpoint)) {
    rec = /music/i.test(endpoint) ? await composeMusic(args) : /sfx/i.test(endpoint) ? await soundEffect(args) : await textToSpeech(args);
    if (runId) recordSpend(runId, rec);
    if (rec.status === 'ok') {
      if (rec.audio) {
        try { fs.writeFileSync(tmp, rec.audio); delete rec.audio; } catch (e) { rec.status = 'failed'; rec.error = e.message; }
      } else if (rec.url) {
        try { await download(rec.url, tmp); } catch (e) { rec.status = 'failed'; rec.error = e.message; } // mock:// fixtures copy locally
      } else { rec.status = 'failed'; rec.error = 'no audio in result'; }
    }
    return rec;
  }
  rec = await falRun(endpoint, args, { timeoutMs: 4 * 60000, runId, shouldStop: runId ? () => isStopped(runId) : undefined });
  if (runId) recordSpend(runId, rec);
  if (rec.status === 'ok') {
    if (!rec.url) { rec.status = 'failed'; rec.error = 'no audio url in result'; }
    else try { await download(rec.url, tmp); } catch (e) { rec.status = 'failed'; rec.error = e.message; }
  }
  return rec;
}

// Generates (or reuses) music and voiceover files. Returns { music, voiceover, notes }.
export async function generateAssets(runId, plan, config = {}) {
  const notes = [];
  if (config.audio === false) return { music: null, voiceover: null, notes: ['audio disabled in config'] };
  const seconds = Math.ceil(planSeconds(plan)) + 2;
  const musicPrompt = plan.audio?.musicPrompt || `${plan.style || 'modern'} instrumental background music for a short promo video`;
  const voText = voiceoverText(plan);
  fs.mkdirSync(runPath(runId, 'audio'), { recursive: true });

  // stable-audio 2.5 ($0.20 a track) for efforts 1-3; ElevenLabs music ($0.60 a minute, richer) for 4-5.
  // A model that worked once is remembered per run (audio/music-model.txt) so a flaky primary
  // is not retried on every compose; the file cache above covers the asset itself.
  const modelMarker = runPath(runId, 'audio/music-model.txt');
  const remembered = fs.existsSync(modelMarker) ? fs.readFileSync(modelMarker, 'utf8').trim() : null;
  const primary = config.musicModel || remembered || ((config.effort || 3) >= 4 ? MUSIC_MODEL : MUSIC_FALLBACK_MODEL);
  const secondary = primary === MUSIC_MODEL ? MUSIC_FALLBACK_MODEL : MUSIC_MODEL;
  // Direct-only extra: a music_v2_5 composition plan whose chunks follow the film's act structure
  // (sparse intro -> building -> peak -> stripped outro), boundaries snapped to scene edges so the
  // score turns with the edit. The fal-hosted endpoint takes only a prompt, so fallback strips it.
  const directMusicPlan = elevenEnabled()
    ? buildCompositionPlan({ totalMs: seconds * 1000, musicPrompt, scenes: plan.scenes || [] })
    : null;
  const musicArgs = (m, { forDirect = false } = {}) => {
    if (!m.includes('elevenlabs')) return { prompt: musicPrompt, seconds_total: Math.min(seconds, 190) };
    const base = { prompt: musicPrompt, music_length_ms: seconds * 1000, force_instrumental: true };
    if (forDirect && directMusicPlan) base.compositionPlan = directMusicPlan;
    return base;
  };
  const musicJob = cached(runId, `audio/music-${hash(musicPrompt + seconds)}.mp3`, async (tmp) => {
    let rec = await falToFile(primary, musicArgs(primary, { forDirect: true }), tmp, runId);
    trace(runId, 'music', rec, musicPrompt);
    // The direct ElevenLabs path fails closed on quota/auth — but the same model is also served
    // through fal, so ElevenLabs sound survives an exhausted direct key before we drop to stable-audio.
    // Direct calls are synchronous and unqueued: a failed one created nothing, so the retry is never a duplicate.
    if (rec.status !== 'ok' && !rec.cancelled && useDirectEleven(primary) && rec.provider === 'elevenlabs') {
      notes.push(`music: direct ElevenLabs failed (${rec.error}); trying the fal-hosted ElevenLabs model`);
      rec = await falToFile(primary, musicArgs(primary), tmp, runId, { forceFal: true });
      trace(runId, 'music-fal-fallback', rec, musicPrompt);
    }
    // Auth errors and the spend floor stop audio at once. An unknown submit outcome also means no
    // fallback model: fal may already have the first job, so a second model call would be a duplicate paid request.
    if (rec.status !== 'ok' && !rec.stop && !rec.cancelled && !rec.submitOutcomeUnknown) {
      notes.push(`music: ${primary} failed (${rec.error}); trying ${secondary}`);
      rec = await falToFile(secondary, musicArgs(secondary), tmp, runId);
      trace(runId, 'music-fallback', rec, musicPrompt);
    }
    if (rec.status === 'ok' && rec.endpoint && rec.endpoint !== primary) {
      try { fs.writeFileSync(modelMarker, rec.endpoint); } catch { /* marker is best-effort */ }
    }
    return rec;
  });
  const voJob = voText
    ? cached(runId, `audio/voiceover-${hash(voText)}.mp3`, async (tmp) => {
        const voice = typeof plan.audio.voiceover === 'object' && plan.audio.voiceover.voice ? plan.audio.voiceover.voice : 'Rachel';
        const voiceSettings = typeof plan.audio.voiceover === 'object' && plan.audio.voiceover.voiceSettings ? plan.audio.voiceover.voiceSettings : undefined;
        let rec = await falToFile(TTS_MODEL, { text: voText, voice, voiceSettings }, tmp, runId);
        trace(runId, 'voiceover', rec, voText);
        if (rec.status !== 'ok' && !rec.cancelled && rec.provider === 'elevenlabs') {
          notes.push(`voiceover: direct ElevenLabs failed (${rec.error}); trying the fal-hosted model`);
          rec = await falToFile(TTS_MODEL, { text: voText, voice }, tmp, runId, { forceFal: true });
          trace(runId, 'voiceover-fal-fallback', rec, voText);
        }
        return rec;
      })
    : Promise.resolve({ file: null });

  // Sound-effect cues: plan.audio.sfx = [{ at, text, duration }] — foley for the moments the
  // planner marks (a scan click, a receipt tearing, room tone). Direct ElevenLabs only; fal
  // hosts no sound-effects endpoint, so without a key the cues are skipped with an honest note.
  // Each cue is cached by content hash, generated in parallel with music and voiceover.
  const sfxCues = (Array.isArray(plan.audio?.sfx) ? plan.audio.sfx : [])
    .filter((c) => c && typeof c.text === 'string' && typeof c.at === 'number' && c.at >= 0)
    .slice(0, 8);
  const sfxJobs = sfxCues.map((cue, i) =>
    cached(runId, `audio/sfx-${i}-${hash(cue.text + (cue.duration || ''))}.mp3`, async (tmp) => {
      if (!elevenEnabled()) return { status: 'failed', error: 'sfx needs the direct ElevenLabs API (no fal-hosted equivalent)', duration_ms: 0, provider: 'elevenlabs' };
      const rec = await falToFile('elevenlabs/sfx/v3', { text: cue.text, duration_seconds: cue.duration || null, prompt_influence: cue.promptInfluence }, tmp, runId);
      trace(runId, `sfx-${i}`, rec, cue.text);
      return rec;
    })
  );

  const [m, v, ...sfxResults] = await Promise.all([musicJob, voJob, ...sfxJobs]);
  if (!m.file) notes.push(`music generation failed: ${m.rec?.error}`);
  if (voText && !v.file) notes.push(`voiceover generation failed: ${v.rec?.error}`);
  const sfx = [];
  sfxResults.forEach((r, i) => {
    if (r.file) sfx.push({ file: r.file, at: sfxCues[i].at, duration: sfxCues[i].duration || null });
    else if (r.rec) notes.push(`sfx "${sfxCues[i].text.slice(0, 40)}" skipped: ${r.rec.error}`);
  });
  const stopped = [m.rec, v.rec, ...sfxResults.map((r) => r.rec)].find((r) => r?.stop)?.error || null;
  if (stopped) notes.push(`audio stopped: ${stopped}`);
  return { music: m.file, voiceover: v.file, sfx, notes, stopped };
}

function trace(runId, kind, rec, prompt) {
  try {
    appendTraceLocked(runId, {
      name: `audio:${kind}`, stage: 'composition', model: rec.endpoint, prompt,
      inputs: rec.arguments, tool_calls: [toolCall(rec)], outputs: { status: rec.status, url: rec.url, error: rec.error }, duration_ms: rec.duration_ms,
    });
  } catch {}
}

// Mixes music (ducked under voiceover) to exactly `total` seconds, normalised to -14 LUFS (social platforms).
export async function mixBed({ music, voiceover, sfx = [], total, outFile, shouldStop }) {
  if (!music && !voiceover && !sfx.length) return null;
  const inputs = [];
  const parts = [];
  let idx = 0;
  const fadeOut = Math.max(0, total - 1.5).toFixed(2);
  if (music) {
    inputs.push('-stream_loop', '-1', '-i', music);
    parts.push(`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${total},afade=in:d=0.4,afade=out:st=${fadeOut}:d=1.5,volume=${voiceover ? 0.55 : 1}[m]`);
    idx++;
  }
  if (voiceover) {
    inputs.push('-i', voiceover);
    parts.push(`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=400|400,apad,atrim=0:${total}[vo]`);
    idx++;
  }
  // Foley cues sit on top of the bed at their scene timestamps, slightly under the music level —
  // felt more than heard. Each is delayed into place and trimmed to the film.
  const sfxLabels = [];
  for (const [i, cue] of sfx.entries()) {
    if (!cue.file) continue;
    inputs.push('-i', cue.file);
    const ms = Math.round(cue.at * 1000);
    parts.push(`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}|${ms},apad,atrim=0:${total},volume=0.85[sfx${i}]`);
    sfxLabels.push(`[sfx${i}]`);
    idx++;
  }
  let out;
  const layers = [];
  if (music && voiceover) {
    parts.push('[vo]asplit=2[vo1][vo2]', '[m][vo1]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=400[md]');
    layers.push('[md]', '[vo2]');
  } else {
    if (music) layers.push('[m]');
    if (voiceover) layers.push('[vo]');
  }
  layers.push(...sfxLabels);
  if (layers.length > 1) {
    parts.push(`${layers.join('')}amix=inputs=${layers.length}:normalize=0[mix]`);
    out = '[mix]';
  } else out = layers[0];
  parts.push(`${out}loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,apad,atrim=0:${total}[a]`);
  await ff([...inputs, '-filter_complex', parts.join(';'), '-map', '[a]', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', outFile], { shouldStop });
  return (await probeDuration(outFile)) ? outFile : null;
}
