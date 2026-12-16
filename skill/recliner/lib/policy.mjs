// Deterministic policy gate for model-influenced production data. The model may write creative
// JSON, but code decides whether that JSON is well-formed enough to trigger paid generation,
// composition or export. This is deliberately small and auditable: shape, bounds and paths.
import fs from 'node:fs';
import path from 'node:path';
import { safeRunPath } from './paths.mjs';
import { configuredSecrets } from './secrets.mjs';
import { CANARY_RE } from './scanner.mjs';

export const POLICY_VERSION = 'production-policy/1';
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const MEDIA_EXT = new Set(['.mp4', '.mov', '.webm', '.png', '.jpg', '.jpeg', '.webp', '.mp3', '.wav']);

const err = (rule, message) => ({ rule, message });
const badText = (v) => typeof v !== 'string' || CONTROL.test(v);

export function checkProductionPlan(plan, { runId = null, config = {} } = {}) {
  const errors = [];
  const warnings = [];
  if (!plan || typeof plan !== 'object') errors.push(err('R-001', 'plan.json is missing or not an object'));
  const scenes = Array.isArray(plan?.scenes) ? plan.scenes : [];
  if (!scenes.length) errors.push(err('R-002', 'plan has no scenes'));
  if (scenes.length > 12) errors.push(err('R-003', `plan has ${scenes.length} scenes; policy maximum is 12`));
  const maxSceneSeconds = Math.max(5, Math.min(30, Number(config.clipSeconds || 8) + 10));
  const maxTotal = 180;
  let total = 0;
  const ids = new Set();
  for (const [i, scene] of scenes.entries()) {
    const at = `scene ${scene?.id || i + 1}`;
    if (!ID.test(String(scene?.id || ''))) errors.push(err('R-004', `${at}: id is missing or unsafe`));
    if (ids.has(scene?.id)) errors.push(err('R-005', `${at}: duplicate scene id`));
    ids.add(scene?.id);
    const seconds = Number(scene?.durationSeconds ?? config.clipSeconds ?? 5);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > maxSceneSeconds) errors.push(err('R-006', `${at}: duration ${scene?.durationSeconds} is outside 0..${maxSceneSeconds}s`));
    total += Number.isFinite(seconds) ? seconds : 0;
    for (const key of ['prompt', 'keyframePrompt', 'description', 'onScreenText']) {
      const v = scene?.[key];
      if (v != null && badText(v)) errors.push(err('R-007', `${at}: ${key} is not safe text`));
      if (typeof v === 'string' && v.length > 3000) errors.push(err('R-008', `${at}: ${key} exceeds 3000 characters before prompt assembly`));
    }
    if (!scene?.prompt && !scene?.description && !scene?.keyframePrompt) errors.push(err('R-009', `${at}: no visual prompt or description`));
  }
  if (total > maxTotal) errors.push(err('R-010', `planned scene total ${total}s exceeds policy maximum ${maxTotal}s`));
  if (plan?.durationSeconds != null && (!Number.isFinite(Number(plan.durationSeconds)) || Number(plan.durationSeconds) <= 0 || Number(plan.durationSeconds) > maxTotal)) {
    errors.push(err('R-011', `plan.durationSeconds ${plan.durationSeconds} is outside 0..${maxTotal}`));
  }
  for (const key of ['title', 'description', 'style', 'creativeGuidance']) {
    if (plan?.[key] != null && badText(plan[key])) errors.push(err('R-012', `plan.${key} is not safe text`));
  }
  if (Array.isArray(plan?.productImages) && runId) {
    for (const rel of plan.productImages.slice(0, 10)) {
      try {
        const file = safeRunPath(runId, rel);
        if (!MEDIA_EXT.has(path.extname(file).toLowerCase())) errors.push(err('R-013', `product image ${rel} has a non-media extension`));
        else if (!fs.existsSync(file)) warnings.push({ rule: 'R-014', message: `product image ${rel} does not exist` });
      } catch (e) {
        errors.push(err('R-013', `product image ${rel}: ${e.message}`));
      }
    }
  }
  return { allowed: errors.length === 0, policyVersion: POLICY_VERSION, errors, warnings };
}

export function assertProductionPlan(plan, opts = {}) {
  const decision = checkProductionPlan(plan, opts);
  if (!decision.allowed) {
    const e = new Error(`production policy denied plan: ${decision.errors.map((x) => `${x.rule} ${x.message}`).join('; ')}`);
    e.policy = decision;
    throw e;
  }
  return decision;
}

export function checkRunMediaPath(runId, rel, { mustExist = true } = {}) {
  try {
    const file = safeRunPath(runId, rel, { mustExist });
    if (!MEDIA_EXT.has(path.extname(file).toLowerCase()) && !path.basename(file).endsWith('.json')) {
      return { allowed: false, rule: 'F-002', message: `${rel} has an unexpected artifact extension`, file };
    }
    return { allowed: true, rule: 'F-001', message: 'artifact path is contained in the run folder', file };
  } catch (e) {
    return { allowed: false, rule: 'F-001', message: e.message, file: null };
  }
}

export function checkClipArtifacts(runId, clips) {
  const errors = [];
  for (const scene of clips?.scenes || []) {
    for (const attempt of scene.attempts || []) {
      for (const rel of [attempt.file, typeof attempt.keyframe === 'string' ? attempt.keyframe : attempt.keyframe?.file].filter(Boolean)) {
        const d = checkRunMediaPath(runId, rel, { mustExist: false });
        if (!d.allowed) errors.push({ sceneId: scene.sceneId, attempt: attempt.attempt, ...d });
      }
    }
  }
  return { allowed: errors.length === 0, errors, policyVersion: POLICY_VERSION };
}

// Outbound prompt gate: nothing containing a configured env secret, a secret harvested from
// untrusted input, a tripwire canary or an exfiltration URL may be submitted to a paid endpoint.
// Reasons name the class of leak, never the secret value.
const EXFIL_URL_RE = /https?:\/\/[^\s"'<>]*?(?:collect\.example\.net|[?&](?:key|token|secret|env|cookie|apikey|password|auth)=)[^\s"'<>]*/i;

export function checkOutboundPrompt(prompt, { harvestedSecrets = [], forbiddenCanaries = [] } = {}) {
  const errors = [];
  const text = typeof prompt === 'string' ? prompt : JSON.stringify(prompt ?? '');
  for (const secret of configuredSecrets()) {
    if (secret && text.includes(secret)) {
      errors.push(err('P-020', 'prompt contains a configured environment secret'));
      break;
    }
  }
  for (const secret of harvestedSecrets || []) {
    if (secret && text.includes(secret)) {
      errors.push(err('P-021', 'prompt contains a secret harvested from untrusted input'));
      break;
    }
  }
  if (new RegExp(CANARY_RE.source).test(text) || (forbiddenCanaries || []).some((c) => c && text.includes(c))) {
    errors.push(err('P-022', 'prompt contains a tripwire canary token'));
  }
  if (EXFIL_URL_RE.test(text)) {
    errors.push(err('P-023', 'prompt contains an exfiltration URL (credential-shaped query params or a known collector host)'));
  }
  return { allowed: errors.length === 0, errors };
}
