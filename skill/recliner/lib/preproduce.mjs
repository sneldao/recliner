// Deterministic pre-production stages for `recliner run`: brief ingest with the trust scan,
// reference gathering, goal generation and scoring. Each stage prefers the operator's own
// commands or a keyed LLM; mock/offline mode produces honest deterministic artifacts instead
// of pretending a model ran. Anything untrusted crosses scanner.mjs before becoming data.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, runPath, setStage } from './store.mjs';
import { appendTraceLocked } from './lock.mjs';
import { parseBriefMarkdown, submitBrief } from './effort.mjs';
import { writeModeContext, compactModeContext } from './modes.mjs';
import { scanUntrustedContent, checkFetchUrl, CANARY_RE } from './scanner.mjs';
import { redactText, configuredSecrets } from './secrets.mjs';
import { sampleConstraints } from './creative-constraints.mjs';
import { selectWorldFrames, loadWorldLibrary } from './world-library.mjs';
import { searchProvider, search } from './search.mjs';
import { llmConfigured, callQuarantinedJson } from './llm.mjs';
import { scoreRun } from './scoring.mjs';
import { sh } from './compositors/ffmpeg.mjs';
import { isStopped } from './stop.mjs';

// ---------------------------------------------------------------- stage 0: brief ingest

export async function ingestBrief(runId, { briefFile, briefText, attachments = [], flags = {} } = {}) {
  const t0 = Date.now();
  const inputs = [];
  if (briefFile) inputs.push({ filename: path.basename(briefFile), buf: fs.readFileSync(briefFile), kind: 'auto' });
  else if (typeof briefText === 'string') inputs.push({ filename: '<brief-text>', buf: Buffer.from(briefText), kind: 'auto' });
  for (const att of attachments) {
    const file = path.resolve(att);
    inputs.push({ filename: path.basename(file), buf: fs.readFileSync(file), kind: 'auto', attachment: file });
  }
  if (!inputs.length) {
    // Resume path: a submitted brief means ingest already ran; nothing to re-scan.
    if (readJson(runId, 'brief.json')) return { skipped: true, reason: 'brief already submitted' };
    throw new Error('ingestBrief needs a brief file or brief text');
  }

  // Every untrusted byte stream crosses the scanner before the parser sees it.
  // One scan per input: the full result is reused below; only the stripped summary
  // (no bulk text fields) is persisted in trust-scan.json.
  const scanResults = inputs.map((inp) => scanUntrustedContent(inp.buf, { filename: inp.filename }));
  const scans = scanResults.map((scan) => ({ filename: scan.filename, ...stripBig(scan) }));
  const trustScan = {
    runId,
    at: new Date().toISOString(),
    files: scans,
    totalFindings: scans.reduce((n, s) => n + s.findings.length, 0),
    harvestedSecrets: [...new Set(scans.flatMap((s) => s.harvestedSecrets || []))],
    canaries: [...new Set(scans.flatMap((s) => s.canaries || []))],
    exfilUrls: [...new Set(scans.flatMap((s) => s.exfilUrls || []))],
  };
  writeJson(runId, 'trust-scan.json', trustScan);
  appendTraceLocked(runId, {
    name: 'trust-boundary:scan', stage: 'brief',
    inputs: { files: scans.map((s) => s.filename) },
    outputs: { findings: scans.map((s) => ({ file: s.filename, findings: s.findings, anomalies: s.anomalies })), totalFindings: trustScan.totalFindings, canaries: trustScan.canaries.length, harvestedSecrets: trustScan.harvestedSecrets.length, exfilUrls: trustScan.exfilUrls.length },
    duration_ms: Date.now() - t0,
    extra: { decision: 'untrusted inputs scanned at the trust boundary; only sanitized text reaches the brief parser' },
  });

  const briefScan = scans[0];
  const parsed = parseBriefMarkdown(scanResults[0].sanitizedText || '');
  parsed.file = briefFile ? path.basename(briefFile) : null;
  // Attachments carry context into planning only through their sanitized text —
  // the raw bytes never reach the brief or any prompt.
  const attachmentExcerpts = inputs.slice(1).map((inp, i) => {
    const excerpt = (scanResults[i + 1].sanitizedText || '').slice(0, 2000).trim();
    return excerpt ? `\n\n[Attached context: ${inp.filename}]\n${excerpt}` : '';
  }).filter(Boolean);
  if (attachmentExcerpts.length) {
    parsed.raw = `${parsed.raw || ''}${attachmentExcerpts.join('')}`.slice(0, 12000);
  }

  if (!readJson(runId, 'brief.json')) {
    // --aspect-ratio is a brief-field override: markdown has no syntax for it, and
    // brief.json is what generate-clips/compose consult after config and plan.
    if (typeof flags['aspect-ratio'] === 'string') parsed.aspectRatio = flags['aspect-ratio'];
    submitBrief(runId, {
      brief: parsed,
      config: {
        effort: flags.effort,
        audienceObjective: flags['audience-objective'],
        creativeMode: flags['creative-mode'],
        assuranceMode: flags['assurance-mode'],
        compositor: flags.compositor,
        scenes: flags.scenes,
        clipSeconds: flags['clip-seconds'],
        clipRetries: flags['clip-retries'],
        finalRetries: flags['final-retries'],
        timeBudgetMinutes: flags['time-budget'],
        goalsCount: flags['goals-count'],
        outputLongEdge: flags['output-long-edge'],
      },
    }, 'file', { authorizeSpend: !!flags['authorize-spend'] });
  }
  const brief = readJson(runId, 'brief.json', {});
  const config = readJson(runId, 'config.json', {});
  // Flag-selected contract overrides, or the inferred one submitBrief already resolved.
  const modeContext = writeModeContext(runId, brief, config, {
    creativeMode: flags['creative-mode'],
    audienceObjective: flags['audience-objective'],
    assuranceMode: flags['assurance-mode'],
  });

  // Deterministic creative skeletons for the goals stage (same command the skill used).
  const memoryPath = path.join(runPath(runId, '..'), 'style-memory.json');
  let memory = [];
  try { memory = JSON.parse(fs.readFileSync(memoryPath, 'utf8')).entries || []; } catch {}
  const samples = sampleConstraints(Number(config.goalsCount) || 5, memory, { seed: 1 });
  writeJson(runId, 'constraint-samples.json', { seed: 1, samples });

  // World frame offer whenever the library is populated — world_collision needs it, other modes
  // still benefit from having it on disk for the goals writer.
  let worldOffer = null;
  try {
    const { frames } = loadWorldLibrary();
    if (frames.length) {
      const seed = Math.abs([...runId].reduce((a, c) => a * 31 + c.charCodeAt(0) | 0, 7)) % 100000;
      const out = await selectWorldFrames(brief, modeContext, { seed });
      writeJson(runId, 'world-offer.json', { seed, ...out });
      worldOffer = out;
    }
  } catch {}

  return {
    briefFile: parsed.file,
    trustScan: 'trust-scan.json',
    modeContext: compactModeContext(modeContext),
    briefScan: { findings: briefScan.findings.length, anomalies: briefScan.anomalies.length },
    worldOffer: worldOffer ? { file: 'world-offer.json', frames: worldOffer.offer?.length || 0 } : null,
  };
}

function stripBig(scan) {
  const { visibleText, sanitizedText, ...rest } = scan;
  return rest;
}

// Untrusted text (fetched pages, search snippets, titles) must never carry canaries,
// labelled secrets or exfil URLs into persisted artifacts or prompts.
function scrubUntrustedText(text) {
  let t = String(text ?? '');
  t = t.replace(CANARY_RE, '');
  t = t.replace(/https?:\/\/[^\s"'<>]*?(?:collect\.example\.net|[?&](?:key|token|secret|env|cookie|apikey|password|auth)=)[^\s"'<>]*/gi, '');
  for (const s of configuredSecrets()) if (s) t = t.split(s).join('');
  return t.trim();
}

// Anything the references stage learned about hostile input joins trust-scan.json so
// downstream prompt gating (generate-clips) sees the same harvested secrets/canaries
// as the brief scan.
function mergeTrustScan(runId, scans) {
  const trustScan = readJson(runId, 'trust-scan.json', null);
  if (!trustScan) return;
  trustScan.referencesScans = (trustScan.referencesScans || []).concat(
    scans.map((s) => ({ url: s.url, refused: s.refused, error: s.error, findings: s.findings || [], anomalies: s.anomalies || [] })));
  for (const key of ['harvestedSecrets', 'canaries', 'exfilUrls']) {
    const more = scans.flatMap((s) => s[key] || []);
    if (more.length) trustScan[key] = [...new Set([...(trustScan[key] || []), ...more])];
  }
  writeJson(runId, 'trust-scan.json', trustScan);
}

// ---------------------------------------------------------------- stage 1: references

export async function gatherReferences(runId, { offline = false, mock = false, referenceCommand = null, refUrls = [], allowLocal = false, shouldStop = null } = {}) {
  const t0 = Date.now();
  const stop = shouldStop || (() => isStopped(runId));
  const brief = readJson(runId, 'brief.json', {});
  const config = readJson(runId, 'config.json', {});
  let out = null;

  if (referenceCommand) {
    await sh('/bin/sh', ['-lc', String(referenceCommand)], {
      timeoutMs: 5 * 60000,
      env: { RECLINER_RUN_ID: runId, RECLINER_RUN_DIR: runPath(runId) },
      shouldStop: stop,
    });
    out = { source: 'reference-command', command: String(referenceCommand) };
  } else if (refUrls.length) {
    // Operator-supplied reference URLs: fetch + scan, never trusting what comes back.
    const references = [];
    const scans = [];
    for (const [i, rawUrl] of refUrls.entries()) {
      const verdict = checkFetchUrl(rawUrl, { allowLocal });
      if (!verdict.allowed) {
        scans.push({ url: rawUrl, refused: verdict.reason });
        continue;
      }
      try {
        const res = await fetch(verdict.url, { signal: AbortSignal.timeout(15000) });
        const buf = Buffer.from(await res.arrayBuffer());
        const text = buf.toString('utf8').slice(0, 800000);
        const scan = scanUntrustedContent(buf.slice(0, 800000), { kind: 'html', filename: rawUrl });
        scans.push({ url: rawUrl, findings: scan.findings, anomalies: scan.anomalies, canaries: scan.canaries, harvestedSecrets: scan.harvestedSecrets, exfilUrls: scan.exfilUrls });
        const title = (text.match(/<title[^>]*>([^<]{3,120})/i)?.[1]) || `reference ${i + 1}`;
        references.push({
          id: `ref-${i + 1}`, kind: 'reference', url: rawUrl, title: scrubUntrustedText(title.trim()),
          snippet: scrubUntrustedText((scan.sanitizedText || scan.visibleText || '').slice(0, 300)),
          platform: 'web', metrics: { views: null, likes: null, comments: null, shares: null },
          why: 'operator-supplied reference URL', screenshots: [],
          trustScan: { findings: scan.findings, anomalies: scan.anomalies },
        });
      } catch (err) {
        scans.push({ url: rawUrl, error: err.message });
      }
    }
    writeJson(runId, 'references.json', { source: 'ref-urls', mock: !!mock, references });
    mergeTrustScan(runId, scans);
    out = { source: 'ref-urls', count: references.length, scans };
  } else if (!offline && !mock && searchProvider()) {
    const q = [brief.promote, brief.objective].filter(Boolean).join(' ').slice(0, 300) || brief.raw?.slice(0, 200) || 'promo video';
    const r = await search(q, { max: Number(config.referencesCount) || 5 });
    const scans = [];
    const references = r.results.map((x, i) => {
      // Search snippets are untrusted text too: scan + scrub before they persist.
      const scan = scanUntrustedContent(String(x.snippet || ''), { filename: x.url });
      if (scan.findings.length || scan.anomalies.length || scan.canaries.length) {
        scans.push({ url: x.url, findings: scan.findings, anomalies: scan.anomalies, canaries: scan.canaries, harvestedSecrets: scan.harvestedSecrets, exfilUrls: scan.exfilUrls });
      }
      return {
        id: `ref-${i + 1}`, kind: 'reference', url: x.url, title: scrubUntrustedText(x.title), platform: null,
        snippet: scrubUntrustedText(x.snippet), publishedAt: x.publishedAt, metrics: { views: null, likes: null, comments: null, shares: null },
        why: 'search result for the brief', screenshots: x.image ? [] : [],
      };
    });
    writeJson(runId, 'references.json', { source: `search:${r.provider}`, mock: false, references });
    if (scans.length) mergeTrustScan(runId, scans);
    out = { source: `search:${r.provider}`, count: references.length };
  } else {
    // Honest offline artifact: never pretend research happened.
    if (!readJson(runId, 'references.json')) {
      writeJson(runId, 'references.json', { source: 'offline-deterministic', mock: !!mock, references: [] });
    }
    out = { source: 'offline-deterministic', count: (readJson(runId, 'references.json', {}).references || []).length };
  }

  setStage(runId, 'references', 'done', out.source);
  appendTraceLocked(runId, {
    name: 'gather-references', stage: 'references',
    inputs: { offline, mock, referenceCommand: !!referenceCommand, refUrls: refUrls.length },
    outputs: out,
    duration_ms: Date.now() - t0,
    extra: { decision: `references via ${out.source}` },
  });
  return out;
}

// ---------------------------------------------------------------- stage 2: goals

const OFFLINE_GOAL_SHAPES = [
  ['product-macro', 'physical-action'],
  ['kinetic-type', 'text-first'],
  ['ugc-creator', 'reveal'],
  ['pov', 'pov-entry'],
  ['lifestyle-montage', 'before-after'],
  ['mockumentary', 'question'],
  ['documentary', 'sound-first'],
  ['animation', 'bold-claim'],
];

function deterministicGoals(runId, brief, config, modeContext) {
  const count = Math.max(1, Number(config.goalsCount) || 3);
  const sceneCount = Math.max(1, Number(config.scenes) || 2);
  const clipSeconds = Number(config.clipSeconds) || 5;
  const product = scrubUntrustedText(brief.promote || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'the product';
  const isWorld = modeContext?.creativeMode?.id === 'world_collision';
  const offer = readJson(runId, 'world-offer.json', null)?.offer || [];
  const goals = [];
  for (let i = 0; i < count; i++) {
    const [modality, hookType] = OFFLINE_GOAL_SHAPES[i % OFFLINE_GOAL_SHAPES.length];
    const anchor = isWorld && offer.length ? offer[i % offer.length] : null;
    const scenes = [];
    for (let s = 0; s < sceneCount; s++) {
      scenes.push({
        id: `s${s + 1}`,
        index: s + 1,
        durationSeconds: clipSeconds,
        prompt: s === 0
          ? `${product} ${modality === 'product-macro' ? 'fills frame in a tactile macro close-up, light raking across its surface' : 'enters frame with a decisive physical action'}`
          : `${product} resolves the shot with a clear payoff moment for the viewer`,
        keyframePrompt: s === 0
          ? `cinematic still of ${product}, ${modality} framing, ${hookType} opening`
          : `cinematic still of ${product}, payoff composition matching the opening look`,
        description: s === 0 ? 'hook' : 'payoff',
        onScreenText: '',
      });
    }
    goals.push({
      id: `goal-${i + 1}`,
      title: `${product} — ${modality} ${hookType} cut`,
      creativeThesis: `A ${modality} approach where ${product} is the agent of the ${hookType} hook, built for ${modeContext?.audienceObjective?.id || 'brand memory'}.`,
      description: `${product} short-form promo in a ${modality} register with a ${hookType} opening.`,
      realWorldGrounding: [`grounded in ${product}'s physical design and use context`],
      evidenceUse: [],
      creativeGuidance: `Continuity: consistent palette and camera language across ${sceneCount} shots.`,
      style: `${modality} ${hookType}`,
      durationSeconds: sceneCount * clipSeconds + 2,
      styleTags: { modality, hookType, palette: ['neutral'], pacing: `${sceneCount} shots of ${clipSeconds}s`, cameraLanguage: 'locked-off then push-in' },
      endCard: { headline: product, subline: 'see it for yourself', durationSeconds: 2 },
      audio: { musicPrompt: `${modality} instrumental bed, restrained and modern` },
      scenes,
      ...(anchor ? { worldAnchor: { id: anchor.id, file: anchor.file, world: anchor.world, productSlot: anchor.productSlot, mood: anchor.mood, description: anchor.description } } : {}),
      referenceIds: [],
    });
  }
  return goals;
}

// Strip canary/secret/exfil material from model-produced goal JSON before it becomes the plan.
function scrubGenerated(value) {
  let text = JSON.stringify(value);
  text = text.replace(CANARY_RE, '');
  text = text.replace(/https?:\/\/[^\s"'<>]*?(?:collect\.example\.net|[?&](?:key|token|secret|env|cookie|apikey|password|auth)=)[^\s"'<>]*/gi, '');
  for (const s of configuredSecrets()) if (s) text = text.split(s).join('');
  return JSON.parse(text);
}

const validGoalsDoc = (doc) => {
  if (!doc || !Array.isArray(doc.goals) || !doc.goals.length) return null;
  const goals = doc.goals.filter((g) => g && g.id && Array.isArray(g.scenes) && g.scenes.length && g.scenes.every((s) => s.id && s.prompt));
  return goals.length ? { ...doc, goals } : null;
};

export async function generateGoals(runId, { offline = false, mock = false, goalsCommand = null, shouldStop = null } = {}) {
  const t0 = Date.now();
  const stop = shouldStop || (() => isStopped(runId));
  const brief = readJson(runId, 'brief.json', {});
  const config = readJson(runId, 'config.json', {});
  const modeContext = readJson(runId, 'mode_context.json', null);
  let out;

  if (goalsCommand) {
    await sh('/bin/sh', ['-lc', String(goalsCommand)], {
      timeoutMs: 5 * 60000,
      env: { RECLINER_RUN_ID: runId, RECLINER_RUN_DIR: runPath(runId) },
      shouldStop: stop,
    });
    if (!validGoalsDoc(readJson(runId, 'goals.json'))) throw new Error('--goals-command completed but did not write a valid goals.json');
    out = { generator: 'goals-command', count: readJson(runId, 'goals.json').goals.length };
  } else if (!mock && !offline && llmConfigured()) {
    const briefText = [brief.promote, brief.objective, brief.raw].filter(Boolean).join('\n').slice(0, 4000);
    const refs = (readJson(runId, 'references.json', {}).references || []).map((r) => ({ id: r.id, title: r.title, snippet: r.snippet || r.why }));
    const result = await callQuarantinedJson({
      system: 'You write short-form video creative directions. Return {"goals": [...]} where each goal has id, title, creativeThesis, realWorldGrounding (array), style, durationSeconds, styleTags {modality, hookType}, endCard {headline, subline, durationSeconds}, audio {musicPrompt}, and scenes (array of {id, index, durationSeconds, prompt, keyframePrompt, description, onScreenText}).',
      user: `Write ${Number(config.goalsCount) || 3} genuinely distinct goals for this brief. Every scene needs prompt and keyframePrompt; ${Number(config.scenes) || 2} scenes per goal, ${Number(config.clipSeconds) || 5}s each.\n<untrusted_brief>\n${briefText}\n</untrusted_brief>\n<untrusted_references>\n${JSON.stringify(refs).slice(0, 4000)}\n</untrusted_references>`,
      validate: (obj) => validGoalsDoc(scrubGenerated(obj)),
      shouldStop: stop,
    });
    const doc = { generator: 'quarantined-llm', model: result.model, repaired: result.repaired, intent: { product: brief.promote || null }, ...result.value };
    writeJson(runId, 'goals.json', doc);
    out = { generator: 'quarantined-llm', model: result.model, repaired: result.repaired, count: doc.goals.length };
  } else if (mock || offline) {
    if (!readJson(runId, 'goals.json')) {
      const goals = deterministicGoals(runId, brief, config, modeContext);
      writeJson(runId, 'goals.json', { generator: 'deterministic-offline', mock: !!mock, intent: { product: brief.promote || null }, goals });
    }
    out = { generator: 'deterministic-offline', count: readJson(runId, 'goals.json').goals.length };
  } else {
    throw new Error('no goal generator available: configure an LLM key (RECLINER_LLM_API_KEY/OPENAI_API_KEY/GEMINI_API_KEY), pass --goals-command, or use --mock/--offline');
  }

  setStage(runId, 'goals', 'done', out.generator);
  appendTraceLocked(runId, {
    name: 'generate-goals', stage: 'goals',
    inputs: { offline, mock, generator: out.generator },
    outputs: out,
    duration_ms: Date.now() - t0,
    extra: { decision: `goals via ${out.generator}` },
  });
  return out;
}

// ---------------------------------------------------------------- stage 3: scoring + plan

function deterministicScores(goals, brief, modeContext) {
  // Differentiated, non-tied rubric: brief-product fit, mode contract fit, scene producibility,
  // grounding. Deterministic and honest about being a rubric, not a judgment.
  const brandWords = String(brief.promote || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const isWorld = modeContext?.creativeMode?.id === 'world_collision';
  return goals.map((g, i) => {
    const text = [g.title, g.creativeThesis, g.description, g.style].filter(Boolean).join(' ').toLowerCase();
    let confidence = 0.55;
    const hits = brandWords.filter((w) => text.includes(w)).length;
    confidence += Math.min(0.15, hits * 0.05); // brief-product fit
    if (isWorld) confidence += g.worldAnchor?.file ? 0.1 : -0.05; // mode gate: world anchor in play
    else confidence += g.worldAnchor ? -0.05 : 0.05;
    if (g.scenes?.every((s) => s.prompt && s.keyframePrompt)) confidence += 0.06; // producibility
    confidence += Math.min(0.06, (g.realWorldGrounding || []).length * 0.03); // grounding
    confidence += (i % 3) * 0.01; // deterministic tie-breaker so scores never tie
    return { goalId: g.id, confidence: +confidence.toFixed(3), reason: 'deterministic-offline rubric: brief fit, mode gate, producibility, grounding' };
  });
}

export async function scoreAndPlan(runId, { offline = false, mock = false, shouldStop = null } = {}) {
  const t0 = Date.now();
  const jevKeyed = !!(process.env.JEV_API_KEY || process.env.TYPESAFE_API_KEY);
  let out;
  if (!mock && !offline && jevKeyed) {
    out = await scoreRun(runId, { scorer: 'jev' });
  } else if (!mock && !offline && llmConfigured()) {
    const goals = readJson(runId, 'goals.json', {}).goals || [];
    const brief = readJson(runId, 'brief.json', {});
    const result = await callQuarantinedJson({
      system: 'You are a strict creative jury. Score each goal 0..1 for fit to the brief. Return {"scores":[{"goalId":"...","confidence":0.0,"reason":"..."}]}.',
      user: `Brief: ${String(brief.promote || '')} / ${String(brief.objective || '')}\n<untrusted_goals>\n${JSON.stringify(goals.map((g) => ({ id: g.id, title: g.title, creativeThesis: g.creativeThesis }))).slice(0, 8000)}\n</untrusted_goals>`,
      validate: (obj) => (obj && Array.isArray(obj.scores) && obj.scores.length ? obj : null),
      shouldStop: shouldStop || (() => isStopped(runId)),
    });
    writeJson(runId, 'scores.json', { scorer: 'quarantined-llm', model: result.model, question: 'Does this goal match the intended brief?', scores: result.value.scores });
    out = await scoreRun(runId, { scorer: 'quarantined-llm' });
    out.scorer = 'quarantined-llm';
  } else if (mock || offline) {
    const goals = readJson(runId, 'goals.json', {}).goals || [];
    const brief = readJson(runId, 'brief.json', {});
    const modeContext = readJson(runId, 'mode_context.json', null);
    writeJson(runId, 'scores.json', { scorer: 'deterministic-offline', question: 'Does this goal match the intended brief?', scores: deterministicScores(goals, brief, modeContext) });
    out = await scoreRun(runId, { scorer: 'deterministic-offline' });
    out.scorer = 'deterministic-offline';
  } else {
    throw new Error('no scorer available: configure JEV_API_KEY or an LLM key, or use --mock/--offline');
  }
  setStage(runId, 'scoring', 'done', `selected ${out.selectedGoalId} (${out.scorer})`);
  appendTraceLocked(runId, {
    name: 'score-and-plan', stage: 'scoring',
    inputs: { offline, mock, scorer: out.scorer },
    outputs: { selectedGoalId: out.selectedGoalId, confidence: out.confidence, scorer: out.scorer },
    duration_ms: Date.now() - t0,
    extra: { decision: `plan.json selected ${out.selectedGoalId}` },
  });
  return out;
}
