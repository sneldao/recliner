// Tiered repair routing: map a validation failure to the cheapest fix that can plausibly work.
//
// Lineage: Andreas's failure-mode table routes each failure to a station — regen-seed (same prompt,
// new seed: cheapest, for random generation noise), regen-prompt (steer/rewrite: for systematic
// mismatch) or re-pick (a different world frame: for fit failures). Recliner validators are LLM
// sub-agents whose judgments vary; this module makes the routing of those judgments deterministic,
// so the same evidence always produces the same repair strategy, and escalation is explicit.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, runPath } from './store.mjs';
import { loadWorldLibrary } from './world-library.mjs';

export const ROUTES = {
  'regen-seed': {
    label: 'regenerate, same prompt (new seed)',
    cost: 'low',
    when: 'random generation noise: anatomy warps, melting, unrequested cuts, frozen frames — a fresh sample often lands it',
  },
  'regen-prompt': {
    label: 'regenerate with steering (rewrite positively)',
    cost: 'low',
    when: 'systematic mismatch: product missing, wrong product, generic atmosphere, no payoff, weak hook — the prompt itself is under-specified',
  },
  're-pick': {
    label: 're-pick a different world frame',
    cost: 'medium',
    when: 'fit failure: the world itself does not suit the product, or the anchor keeps producing the same failure after steering',
  },
};

// failure-id → first route. Unlisted ids default to regen-prompt (most failures are prompt-fixable).
const FIRST_ROUTE = {
  anatomy_or_object_slop: 'regen-seed',
  unrequested_cut_or_scene_jump: 'regen-seed',
  frozen_or_black_frames: 'regen-seed',
  broken_clip: 'regen-seed',
  no_audio: 'regen-seed',
  ip_safe: 're-pick',
};

// Gate ids whose failure means the world fit is wrong, not the execution.
const REPICK_GATES = ['world_collision.ip_safe'];
const WORLD_QUALITY_GATES = ['world_collision.world_legible'];

// The failure ids a validation can carry, normalised out of whichever fields the validator used.
export function failureIdsOf(validation = {}) {
  const ids = new Set();
  for (const key of ['slop', 'fix', 'failureId', 'failure']) {
    const v = validation[key];
    if (typeof v === 'string') ids.add(v);
    if (Array.isArray(v)) v.filter((x) => typeof x === 'string').forEach((x) => ids.add(x));
  }
  for (const r of validation.repairs || []) {
    if (typeof r === 'string') ids.add(r);
    else if (r?.failureId) ids.add(r.failureId);
    else if (r?.id) ids.add(r.id);
  }
  for (const g of validation.gateResults || []) {
    if (g && g.passed === false && g.id) ids.add(g.id.replace(/^mode\./, ''));
  }
  return [...ids];
}

// Which routes have already been tried for this scene, from clips.json attempt history.
// `phase` scopes the history to the artifact being judged: a keyframe repair route recorded
// on an attempt must not count as a clip retry (they share attempt numbering).
export function routesTried(sceneEntry, { phase = 'clip' } = {}) {
  const tried = [];
  for (const a of (sceneEntry?.attempts || [])) {
    if (!a.repairRoute) continue;
    if (a.repairRoutePhase && a.repairRoutePhase !== phase) continue;
    tried.push({ route: a.repairRoute, attempt: a.attempt, validation: a.validation || null });
  }
  return tried;
}

// Deterministic routing decision.
// Inputs: the validation that failed, the scene's attempt history, whether keyframes are on.
// Output: { route, reason, steering, escalate, repeatCount } — pure, no IO.
export function routeRepair(validation = {}, { history = [], keyframes = true } = {}) {
  const ids = failureIdsOf(validation);
  const score = validation.score ?? 0;

  // Hard evidence first: explicit re-pick gates mean the anchor itself is the problem.
  if (ids.some((id) => REPICK_GATES.some((g) => id.includes(g) || id === g))) {
    return { route: 're-pick', reason: `gate failure (${ids.filter((id) => REPICK_GATES.some((g) => id.includes(g) || id === g)).join(', ')}) means this anchor frame is wrong for the brief, not merely under-directed`, steering: validation.steering || null, repeatCount: 0, failureIds: ids };
  }

  // How many times the leading failure already retried: escalation is a function of repetition.
  const primary = ids[0] || (score <= 30 ? 'product_missing_or_late' : 'unspecified_low_score');
  const first = FIRST_ROUTE[primary] || 'regen-prompt';
  const repeats = history.filter((h) => {
    const hIds = failureIdsOf(h.validation || {});
    return hIds.includes(primary) || (!hIds.length && h.validation && (h.validation.score ?? 100) <= (validation.score ?? 0) + 5);
  }).length;

  if (first === 'regen-seed') {
    if (repeats === 0) {
      return { route: 'regen-seed', reason: `${primary} is random generation noise; resample once before spending steering effort`, steering: null, repeatCount: repeats, failureIds: ids };
    }
    return { route: 'regen-prompt', reason: `${primary} survived a resample, so it is systematic: steer the prompt positively (simplify action, widen frame, reduce hand-object complexity)`, steering: validation.steering || null, escalate: true, repeatCount: repeats, failureIds: ids };
  }

  // Prompt-fixable failures escalate to re-pick only for world-quality failures with an anchor in play,
  // or after two repeated steered failures of any kind.
  const worldish = ids.some((id) => WORLD_QUALITY_GATES.some((g) => id.includes(g))) || !!validation.worldAnchor;
  if (repeats >= 2 || (worldish && repeats >= 1 && ids.some((id) => WORLD_QUALITY_GATES.some((g) => id.includes(g))))) {
    return { route: 're-pick', reason: `${primary} persisted through ${repeats} steered ${repeats === 1 ? 'retry' : 'retries'}; the world frame is a bad fit for this scene, not just badly directed`, steering: validation.steering || null, escalate: true, repeatCount: repeats, failureIds: ids };
  }
  return { route: 'regen-prompt', reason: `${primary} is systematic: steer the prompt with the validator's concrete positive shot description`, steering: validation.steering || null, repeatCount: repeats, failureIds: ids };
}

// Choose the next world frame for a re-pick: best-ranked frame in the offer that this scene has not
// already failed on, preferring a different world for genuine variety. Deterministic given the offer.
export function pickNextFrame(offer = [], { excludeIds = [], preferDifferentWorldThan = null } = {}) {
  const excluded = new Set(excludeIds.filter(Boolean));
  const candidates = offer.filter((f) => !excluded.has(f.id));
  if (!candidates.length) return null;
  const otherWorld = candidates.find((f) => preferDifferentWorldThan && f.world !== preferDifferentWorldThan);
  return otherWorld || candidates[0];
}

// Full IO helper: read validation + clips + offer for a scene, return the actionable route.
export function repairRouteFor(runId, sceneId, attempt) {
  const validationFile = runPath(runId, `clips/${sceneId}/${attempt}.validation.json`);
  const keyframeValidationFile = runPath(runId, `clips/${sceneId}/${attempt}.keyframe.validation.json`);
  const validation = readJson(runId, `clips/${sceneId}/${attempt}.validation.json`, null)
    || readJson(runId, `clips/${sceneId}/${attempt}.keyframe.validation.json`, null);
  if (!validation) throw new Error(`no validation for ${sceneId} attempt ${attempt}`);
  const isKeyframe = !fs.existsSync(validationFile) && fs.existsSync(keyframeValidationFile);
  const clips = readJson(runId, 'clips.json', { scenes: [] });
  const sceneEntry = (clips.scenes || []).find((s) => s.sceneId === sceneId);
  const history = routesTried(sceneEntry, { phase: isKeyframe ? 'keyframe' : 'clip' });
  const decision = routeRepair(validation, { history });
  const out = { sceneId, attempt, isKeyframe, score: validation.score ?? null, ...decision };

  if (decision.route === 're-pick') {
    const offerDoc = readJson(runId, 'world-offer.json', null);
    const plan = readJson(runId, 'plan.json', {});
    const scene = (plan.scenes || []).find((s) => s.id === sceneId);
    const currentAnchor = scene?.worldAnchor || plan.worldAnchor || null;
    const failedIds = (sceneEntry?.attempts || []).map((a) => a.keyframe?.worldAnchor?.id).filter(Boolean);
    if (currentAnchor?.id) failedIds.push(currentAnchor.id);
    if (offerDoc?.offer?.length) {
      const next = pickNextFrame(offerDoc.offer, { excludeIds: failedIds, preferDifferentWorldThan: currentAnchor?.world || null });
      out.worldFrame = next ? { id: next.id, file: next.file, world: next.world, productSlot: next.productSlot, mood: next.mood, description: next.description } : null;
      if (!next) out.warning = 'no unused frames remain in world-offer.json; widen the offer or fall back to regen-prompt';
    } else {
      const { frames } = loadWorldLibrary();
      const next = pickNextFrame(frames, { excludeIds: failedIds, preferDifferentWorldThan: currentAnchor?.world || null });
      out.worldFrame = next ? { id: next.id, file: next.file, world: next.world, productSlot: next.productSlot, mood: next.mood, description: next.description } : null;
      out.offerSource = 'full library (no world-offer.json)';
    }
  }
  return out;
}
