# Recliner contracts

The interfaces every stage, page and teammate builds against. Change them here first.

## Layout and ownership

```text
skill/recliner/
  SKILL.md, steps/, examples/     skill instructions and per-stage sub-agent steps
  bin/recliner.mjs                dispatcher: do not edit; add bin/commands/<name>.mjs
  bin/commands/                   one file per CLI command
  lib/store.mjs, lib/env.mjs      shared kernel: run store, state, traces, keys
  lib/                            other shared code (effort presets, fal client, compositors)
  web/                            Brief / live run, Steps and Result pages
runs/<runId>/                     one folder per run (gitignored)
outputs/<brief-slug>/             hackathon export: final.mp4 + traces.json + creative_rationale.json (+ validation evidence when present)
.env                              FAL_KEY, JEV_API_KEY, TAVILY_API_KEY, PARALLEL_API_KEY (gitignored; main checkout's .env is shared by worktrees)
```

CLI is `node skill/recliner/bin/recliner.mjs <command>`, written `recliner` below.
Node 22, ES modules, no dependencies unless unavoidable, no build step.

## Stages

Ids, in order: `brief`, `references`, `goals`, `scoring`, `clips`, `clip_validation`, `composition`, `final_validation`, `output`.
Each stage calls `recliner stage <runId> <id> running` at start and `done` (or `failed <note>`) at end, and appends at least one step to the trace with `recliner trace <runId> <step.json>`.

## Run folder files

All JSON. Paths inside files are relative to the run folder.

**`state.json`** (drives the live workflow diagram; written only through `setStage`)
`{ runId, status: awaiting_brief|running|done|failed|cancelled, currentStage, stages: [{ id, label, status: pending|running|retrying|done|failed|skipped, startedAt, finishedAt, note }], createdAt, updatedAt }`

**`STOP`** (presence-only file; the kill switch)
Written by `recliner stop <runId>`, `POST /api/runs/<id>/stop` or the Stop button in the run inspector. Long-running commands check for it: fal queue jobs in flight are cancelled through their `cancel_url`, jobs not yet started are skipped as `cancelled`, `compose` refuses to start. Never removed by the pipeline. See `lib/stop.mjs`.

**`spend.json`** (per-run cost tracking; written through `recordSpend` in `lib/spend.mjs`)
`{ estimatedUsd, calls, capUsd, byEndpoint: { <endpoint>: usd }, updatedAt }`. Every completed paid fal call records its exact cost when fal reports one, else the conservative estimate from `lib/fal.mjs` `estimateCost`. Jobs that would start at or past `capUsd` (env `RECLINER_MAX_RUN_COST`, USD, default 15, 0 disables) are refused before submit. In mock mode all amounts are 0.

**`prefill.json`**: any subset of `brief.json` and `config.json` fields the agent pre-enters on the Brief page.

**`brief.json`** (the only user input)
`{ runId, source: page|file, file, promote, objective, url, platform, videoType, domain, aspectRatio: "9:16"|"16:9"|"1:1", notes, raw, submittedAt }`
`raw` is the original brief text when the brief came from a file.
`file` is the brief's path relative to the repo root (for example `briefs/02-nike.md`) when it came from a file; `export` uses it for `traces.brief` and the `outputs/<brief-slug>/` folder name (falling back to the run slug).

**`config.json`** (effort slider resolved, with user overrides applied)
`{ effort: 1..5, scenes, clipSeconds, parallelism, videoModel, imageModel, resolution, referencesCount, goalsCount, clipRetries, finalRetries, passScore, timeBudgetMinutes, scorer: jev|haiku, compositor: blender|ffmpeg, audio: true|false, keyframes: true|false (default true), audienceObjective: auto|<objective-id>, creativeMode: auto|brandcraft|world_collision, assuranceMode: draft|standard|strict|audit }`
Presets live in `lib/effort.mjs`. Effort 1 must finish a whole run in about 3 minutes (2 scenes, cheapest fast model, 0 retries) for build testing.

**`mode_context.json`** (written by `submitBrief`; the run's creative contract)
`{ selection: { audienceObjective: { id, source, reason }, creativeMode: { id, source, reason }, assuranceMode: { id, source, reason } }, audienceObjective, creativeMode, assuranceMode (including effectivePassScore), directives: { objectiveGates, objectiveQuestions, structuralRules, modeConstraints, modeGates, planningInstructions, repairStrategies } }`
Catalogs live in `taste/objectives.json` and `modes/<mode>/mode.json`. `auto` inference must record its reason in `selection`. Goal writing, Jev scoring, generation prompts, keyframe/clip/final validation and export rationale all read this contract. It is not a display label.

**`references.json`**
`{ references: [{ id, kind: reference|brand, title, url, platform, metrics: { views, likes, comments, shares }, why, structure: { durationSeconds, scenes: [string], pacing, music, hook }, screenshots: [path] }], takeaways: [string], diversityNote }`

**`goals.json`**
`{ goals: [{ id, title, creativeThesis, description, objectiveFit, audienceObjective, creativeMode, realWorldGrounding: [string], creativeGuidance, durationSeconds, aspectRatio, style, referenceIds: [id], audio: { musicPrompt, voiceover }, endCard: { headline, subline, durationSeconds, visualMode?, typography?, materialCue?, accent?, palette? }, styleTags: { modality, hookType, openingAction, palette: [3 colour words], pacing, cameraLanguage, musicGenre }, scenes: [{ id, index, durationSeconds, description, keyframePrompt, prompt, onScreenText }] }] }`
`styleTags` is required (controlled vocabulary for `modality` and `hookType` in steps/goals.md); `score` copies it into `plan.json`, deriving missing fields from `style`, `description` and the scenes (listed in `styleTags.derived`), and `style-memory` records it per run.
`keyframePrompt` is the still (image model); `prompt` is the motion from that still (image-to-video), or the text-to-video prompt when `config.keyframes` is false.

**`scores.json`**
`{ scorer, question, scores: [{ goalId, confidence: 0..1, reason }], selectedGoalId }`

**`plan.json`**: the selected goal, unchanged in shape, plus `{ goalId, confidence, modeContext, audienceObjective, creativeMode, assuranceMode }`. `score` guarantees `endCard` and a `keyframePrompt` per scene, preserving optional end-card art direction (`visualMode`, `typography`, `materialCue`, `accent`, `palette`), and adds `productImages: [path]` (run-relative, up to 3): the brand reference's selected front/hero product photos, the ground truth for the product's look and the image references for keyframe generation. The brand entry in `references.json` carries them as `productImages` (plus `rejectedImages: [{ path, reason }]`). This is the input to clip generation. End cards default to `visualMode: final-frame` during composition, so the closing card inherits the film's palette, texture and product presence instead of falling back to a generic neutral template.

**`clips.json`**
`{ scenes: [{ sceneId, acceptedKeyframe, acceptedAttempt, attempts: [{ attempt, keyframe: { file: "clips/<sceneId>/<attempt>.keyframe.png", prompt, model, requestId, status: generating|generated|failed, error, validation }, file: "clips/<sceneId>/<attempt>.mp4", model, prompt, steering, requestId, status: generating|generated|failed, error, durationSeconds, validation: { score: 0..100, passed, reason, steering, gateResults: [{ id, passed, note }] } }] }] }`
`acceptedAttempt` is the highest scoring attempt, whether or not it passed. `acceptedKeyframe` is the attempt holding the highest scoring still; `generate-clips` (video) animates it.
Also written by `generate-clips`: attempt `status: pending` for a still-only attempt whose video is not made yet (`--keyframes-only`); attempt `mode: image-to-video|text-to-video|ken-burns` (`ken-burns`: fal timed out or failed, so the clip is a local move over the still) and `notes: [string]`; `keyframe.url` (fal CDN) and `keyframe.reference` (the still it was made from, for scenes after the first).
Config keys read by `generate-clips` beyond the list above: `clipTimeoutSeconds` (default 240), `referenceImageModel` (default `fal-ai/flux-2/flash/edit`, `false` disables). Env `RECLINER_MIN_BALANCE` (USD, default 100, 0 disables) is the fal spend floor below which every paid call is refused; env `RECLINER_MAX_RUN_COST` (USD, default 15) caps per-run estimated spend. Env `RECLINER_MOCK=1` fixtures all paid generation from `examples/mock-assets/` at zero cost, labelled `mock: true` in traces.
Keyframe validators write `clips/<sceneId>/<attempt>.keyframe.validation.json` (`{ sceneId, attempt, score, passed, reason, gateResults, steering }`), merged by `accept-clips` into `keyframe.validation`.
Validation sub-agents run in parallel, so they never write `clips.json`: each writes `clips/<sceneId>/<attempt>.validation.json` (`{ sceneId, attempt, score, passed, reason, gateResults, steering }`) and `accept-clips` merges them.

**`result.json`**
`{ results: [{ id, attempt, file: "compositions/<attempt>/final.mp4", thumbnail, compositor, durationSeconds, endCard: { headline, subline, seconds, visualMode, typography, palette, background: { mode, source, at } }, validation: { score: 0..100, passed, reason, breakdown: { hook, briefFit, objectiveModeFit, craft, originality, slop }, gateResults: [{ id, passed, evidence, cap }], slopHits, biggestProblem }, technicalValidation: { status, report, repairPlan, contactSheet, blockerCount, majorCount, minorCount, wallTimeMs, mode } }], selectedId }`
`selectedId` is the highest scoring result.
The final validator writes `compositions/<attempt>/validation.json` (`{ id, attempt, score, passed, reason, breakdown, gateResults, slopHits, biggestProblem, repairs: [{ sceneId, steering }] }`) and `rank` merges it.

`technicalValidation` is written by `validate-output`. It is deterministic ffmpeg/audio validation, separate from the creative validator's `validation` score. The report and repair plan live beside the composition (`compositions/<attempt>/validation_report.json`, `repair_plan.json`, `contact-sheet.png`) and are copied into `outputs/<brief-slug>/` by `export` when present. In video-only mode Blender scene metadata gates are skipped because this pipeline uses Blender as a compositor rather than a scene-generation substrate.

**`creative_rationale.json`** is written by `export` into both the run folder and `outputs/<brief-slug>/`. It compresses the judging story into one artifact: brief, one-sentence creative thesis, real-world grounding, selected goal, end-card art direction/background provenance, scoring evidence, rejected alternatives, references used, compositor, causal decisions and validation evidence. It is explanatory evidence, not a generation input.

**`traces.json`**: shape of `traces.example.json`, appended through `appendTrace`. Each step also carries `stage` and `at`. Creative decisions should use the causal shape flattened onto the step: `causal_shape`, `evidence: [string]`, `decision`, `consequence`, optional `rationale`, `alternatives_rejected`, `before`, `after`. `recliner decision <runId> -` appends this shape from JSON on stdin.

## CLI commands

| Command | Does |
|---|---|
| `serve [--port 4600]` | Serves `web/` and the API; prints the URL |
| `new-run [--slug s] [--prefill file.json] [--brief brief.md] [--audience-objective id] [--creative-mode id] [--assurance-mode id]` | Creates a run. With `--brief`, writes `brief.json`, `config.json` and `mode_context.json` at once (headless). Prints `{ runId, url }` |
| `wait-brief <runId>` | Blocks until `brief.json` exists, then prints it with `config.json` |
| `stage`, `trace` | As above |
| `mode-context [<runId>] [--list]` | Lists objective/mode/assurance catalogs, or re-resolves a run's `mode_context.json` with optional overrides |
| `decision <runId> <decision.json \| ->` | Appends an evidence → decision → consequence causal trace step |
| `taste-memory <runId> \| --recent [n] \| --taxonomy` | Records a finished run's outcome/failure tags or inspects persistent taste memory |
| `generate-clips <runId> [--keyframes-only] [--scene id --steering "..."]` | fal generation, all scenes in parallel, or one scene as a retry attempt. `--keyframes-only` makes stills from `keyframePrompt`; without it, video animates each scene's `acceptedKeyframe` (or text-to-video when `config.keyframes` is false). Updates `clips.json` |
| `preflight [runId] [--probe]` | Checks `FAL_KEY` is set and accepted by fal (free balance check; `--probe` submits a tiny job). Exits 1 with a one-line reason; with a runId, adds a trace step |
| `frames <video> <outDir> [--count 6]` | Extracts evenly spaced frames for validation sub-agents |
| `fetch-ref <runId> <refId> <url> [--kind brand] [--file f]` | Video posts with yt-dlp: 6 frames plus measured `structure.durationSeconds`, `measuredCuts`, `measuredSecondsPerShot`. Otherwise one image, with a Tavily image fallback; origins go in `screenshotSources`. Never fails the stage |
| `search <runId> "<query>" [--max 8] [--recency r]` | Tavily (`TAVILY_API_KEY`) or Parallel (`PARALLEL_API_KEY`). Prints `{ provider, query, results: [{ title, url, snippet, publishedAt, image }], images }`; exits with "no search key configured" without a key |
| `accept-clips <runId>` | Sets `acceptedAttempt` per scene from validation scores |
| `compose <runId>` | Composes accepted clips with the configured compositor (Blender, ffmpeg fallback) and adds audio. Adds an entry to `result.json` |
| `rank <runId>` | Sets `selectedId` in `result.json` |
| `validate-output <runId> [--attempt n] [--strict]` | Runs deterministic technical validation on a composed video, deriving duration gates from `plan.durationSeconds`; writes `validation_report.json`, `repair_plan.json` and `contact-sheet.png`, merges the summary into `result.json`, and appends a trace step |
| `export <runId>` | Copies the selected video, `traces.json`, `creative_rationale.json`, `mode_context.json` and available validation evidence to `outputs/<brief-slug>/`; records the run in taste memory |

## Remote Blender composition

Composition normally uses local Blender when available and falls back to ffmpeg. To run the Blender VSE composition step on a remote host, set:

```bash
RECLINER_REMOTE_BLENDER_HOST=nuncio-vultr
RECLINER_REMOTE_BLENDER_BIN=/home/linuxuser/recliner-tools/blender-4.5.9-linux-x64/blender  # optional override
RECLINER_REMOTE_WORKDIR=recliner-compose                                                   # optional
RECLINER_REMOTE_FONT=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf                  # optional
RECLINER_REMOTE_BLENDER_CPUSET=0-1                                                          # optional, useful on shared hosts
```

The host needs SSH access, ffmpeg-era codecs available to Blender, and the Blender binary. Inputs and `blender_compose.py` are copied to a per-job directory, rendered with `nice`, copied back, and removed unless `RECLINER_REMOTE_KEEP=1` is set for debugging. ffmpeg composition and validation still run locally.

## Server API

| Route | Does |
|---|---|
| `GET /api/runs` | Lists runs with their state |
| `GET /runs/<runId>/<path>` | Serves any run file (JSON, images, video with range requests) |
| `POST /api/runs` | Creates a run, returns `{ runId }` |
| `POST /api/runs/<runId>/brief` | Body `{ brief, config, keys? }`. Writes `brief.json` and `config.json`, sets stage `brief` to done, writes any keys to `.env`. Rejected once a brief exists |
| `GET /api/effort` | Returns the effort presets plus audience-objective, creative-mode and assurance-mode catalogs |
| `GET /api/compare` | Groups runs by brief slug and returns selected videos, scores, theses and mode/objective metadata for the Compare page |

Pages: `/?run=<runId>` (Brief, then the live run view after Start), `/steps.html?run=<runId>`, `/result.html?run=<runId>`, `/compare.html` (same-brief cuts grouped by audience objective and creative mode). Pages poll run files every second; no page writes anything after the brief is submitted.

**`constraint-samples.json`**: written by `sample-constraints` before the goals step. `{ seed, memoryExclusions, samples: [{ index, modality, hookType, emotion, narrativeShape, palette, pacing, cameraLanguage, musicGenre }] }` — deterministic creative skeletons sampled in code, excluding modality+hookType pairs and palettes of the last 3 style-memory entries. Goal-i copies sample-i into its `styleTags` and commits to its emotion/narrativeShape; rejection is allowed only for brand/mode clash and must be explained.

Goals also carry `soundPlan` (music character, key foley, deliberate silence — sound designed with the picture) and brand references carry `brandTokens` (`colours`, `typography`, `voice`, `distinctiveAssets`). Validation outputs add `hardFails` ([string] — any one rejects regardless of score), per-criterion `evidence`, and `top_fix` (the single highest-impact change).
