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
runs/<runId>/                     one folder per run (gitignored); runs/trace-anchors.jsonl anchors terminal trace heads
outputs/<brief-slug>/             export: final.mp4 + hash-chained traces.json + trace-anchor.json + creative_rationale.json (+ validation evidence)
evidence/judge-smoke/               committed zero-cost judge scorecard and control-plane proof artifacts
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

**`spend.json`** (per-run cost control; written under the run lock through `lib/spend.mjs`)
`{ estimatedUsd, reservedUsd, calls, capUsd, byEndpoint: { <endpoint>: usd }, reservations: { <id>: { endpoint, amountUsd, status, createdAt } }, outcomes: [{ id, endpoint, outcome, amountUsd, costKnown, status, requestId, at }], updatedAt }`.
Paid calls are atomically reserved before queue submission and settled when they finish. `outcome` is one of `completed`, `completed-mock`, `released`, `cancelled-after-submit`, `failed-after-submit`, `submit-outcome-unknown` or legacy `recorded-unreserved`. Exact fal cost is used when reported; otherwise the conservative estimate from `lib/fal.mjs` `estimateCost` is used and `costKnown` is false. Reservations that would cross `capUsd` (env `RECLINER_MAX_RUN_COST`, USD, default 15, 0 disables) are refused before submit. In mock mode amounts are 0 but the same ledger path is exercised.

**`budget.json`** (explicit paid-generation authorization)
`{ version, authorized, source, note, capUsd, scope: "paid fal generation for this run only", authorizedAt }`. Written by the Brief page submit, `--authorize-spend`, or an intentional `RECLINER_AUTHORIZE_SPEND=1` environment. `RECLINER_MAX_RUN_COST` alone is only a cap and does not authorize spend.

**`prefill.json`**: any subset of `brief.json` and `config.json` fields the agent pre-enters on the Brief page.

**`brief.json`** (the only user input)
`{ runId, source: page|file, file, promote, objective, url, platform, videoType, domain, aspectRatio: "9:16"|"16:9"|"1:1", notes, raw, submittedAt }`
`raw` is the original brief text when the brief came from a file.
`file` is the brief's path relative to the repo root (for example `briefs/02-nike.md`) when it came from a file; `export` uses it for `traces.brief` and the `outputs/<brief-slug>/` folder name (falling back to the run slug).

**`config.json`** (effort slider resolved, with user overrides applied)
`{ effort: 1..5, scenes, clipSeconds, parallelism, videoModel, imageModel, resolution, referencesCount, goalsCount, clipRetries, finalRetries, passScore, timeBudgetMinutes, scorer: jev|haiku, compositor: blender|ffmpeg, audio: true|false, keyframes: true|false (default true), audienceObjective: auto|<objective-id>, creativeMode: auto|brandcraft|world_collision, assuranceMode: draft|standard|strict|audit, outputLongEdge (default 1920; minimum useful vertical value 1280 for the 720px short-edge validation standard) }`
Presets live in `lib/effort.mjs`. Effort 1 must finish a whole run in about 3 minutes (2 scenes, cheapest fast model, 0 configured retries; the deterministic validation policy may still allow one sub-30 emergency clip repair) for build testing.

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
Config keys read by `generate-clips` beyond the list above: `clipTimeoutSeconds` (default 240), `referenceImageModel` (default `fal-ai/flux-2/flash/edit`, `false` disables). Env `RECLINER_MIN_BALANCE` (USD, default 10, 0 disables) is the fal spend floor below which every paid call is refused; env `RECLINER_MAX_RUN_COST` (USD, default 15) caps per-run estimated spend. Env `RECLINER_MOCK=1` fixtures all paid generation from `examples/mock-assets/` at zero cost, labelled `mock: true` in traces.
Validation workers never write `clips.json`: keyframe validators write `clips/<sceneId>/<attempt>.keyframe.validation.json` and clip validators write `clips/<sceneId>/<attempt>.validation.json` (`{ sceneId, attempt, score, passed, reason, gateResults, steering }`); `accept-clips` merges them. `produce` can invoke an operator-trusted worker through `--clip-validation-command`/`RECLINER_CLIP_VALIDATION_COMMAND`; it receives `RECLINER_RUN_ID`, `RECLINER_RUN_DIR` and `RECLINER_VALIDATION_PHASE=keyframe|clip` and is expected to write those files. Missing artifacts are filled with explicit `unavailable: true` neutral validations, and failing keyframes are retried at least once (cheap stills) and failing clips up to `config.clipRetries`, with one sub-30 emergency clip retry even when `clipRetries` is 0, using their `steering`; every retry round is gated by `config.timeBudgetMinutes`. The command is trusted local shell configuration, never model-supplied input. The bundled reference implementation is `recliner validate-media` (keyframe/clip phases) and `recliner validate-media --phase final` (final composition).

**`result.json`**
`{ results: [{ id, attempt, file: "compositions/<attempt>/final.mp4", thumbnail, compositor, durationSeconds, endCard: { headline, subline, seconds, visualMode, typography, palette, background: { mode, source, at } }, validation: { score: 0..100, passed, reason, breakdown: { hook, briefFit, objectiveModeFit, craft, originality, slop }, gateResults: [{ id, passed, evidence, cap }], slopHits, biggestProblem }, technicalValidation: { status, report, repairPlan, contactSheet, blockerCount, majorCount, minorCount, wallTimeMs, mode } }], selectedId }`
`selectedId` is the highest scoring result.
The final validator writes `compositions/<attempt>/validation.json` (`{ id, attempt, score, passed, reason, breakdown, gateResults, slopHits, biggestProblem, repairs: [{ sceneId, steering }] }`) and `rank` merges it. `produce` invokes it through `--validation-command`/`RECLINER_VALIDATION_COMMAND` with `RECLINER_COMPOSITION_ATTEMPT` in the environment; failing validations with actionable scene repairs trigger at most `config.finalRetries` deterministic regenerate → recompose → revalidate rounds, gated by the same time budget.

`technicalValidation` is written by `validate-output`. It is deterministic ffmpeg/audio validation, separate from the creative validator's `validation` score. The report and repair plan live beside the composition (`compositions/<attempt>/validation_report.json`, `repair_plan.json`, `contact-sheet.png`) and are copied into `outputs/<brief-slug>/` by `export` when present. In video-only mode Blender scene metadata gates are skipped because this pipeline uses Blender as a compositor rather than a scene-generation substrate.

**`creative_rationale.json`** is written by `export` into both the run folder and `outputs/<brief-slug>/`. It compresses the judging story into one artifact: brief, one-sentence creative thesis, real-world grounding, selected goal, end-card art direction/background provenance, scoring evidence, rejected alternatives, references used, compositor, causal decisions and validation evidence. It is explanatory evidence, not a generation input.

**`runner.json`** (deterministic production control-plane journal)
`{ version, name, runId, pid, status: running|done|failed|cancelled, startedAt, updatedAt, finishedAt, currentStep, steps: { <stepId>: { id, stage, status, startedAt, finishedAt, note } }, events: [] }`. `produce` writes it before and after every production step. A new runner process marks stale running steps `interrupted`; artifact checks decide what can be reused. It is the authoritative record of post-plan step sequencing.

**`killbench.json`** (written by `killbench`)
`{ artifact_type: "killbench", version, runId, at, stop, results: { childProcess: { cancelled, latencyMs, error }, falQueuePoll: { cancelled, latencyMs, error, cancelHits } }, passed }`.

**`traces.json`**: shape of `traces.example.json`, appended through `appendTrace`. Each step also carries `stage` and `at`. Every newly appended step carries `prev` and `hash`: `prev` is the prior step hash (or a run-id genesis hash for the first step) and `hash` is SHA-256 over `prev` plus the canonical step body. `recliner verify-trace` detects edits, deletions, reordering and incomplete tails; with `--require-complete`, the final chained step itself must be `run:finished`, `run:stopped` or `run:failed` (top-level metadata does not count). Terminal heads are also written to `runs/trace-anchors.jsonl`; production exports include `trace-anchor.json`. This is tamper evidence, not access control. Creative decisions should use the causal shape flattened onto the step: `causal_shape`, `evidence: [string]`, `decision`, `consequence`, optional `rationale`, `alternatives_rejected`, `before`, `after`. `recliner decision <runId> -` appends this shape from JSON on stdin.

**`trust-scan.json`** (written by `ingestBrief` in `lib/preproduce.mjs`, merged again by `gatherReferences`)
`{ runId, at, files: [{ filename, kind, encoding, encodingMismatch, zeroWidthCount, findings: [{ type, surface?, detail }], anomalies: [{ type, detail }], canaries: [string], harvestedSecrets: [string], exfilUrls: [string] }], referencesScans?: [{ url, refused?, error?, findings, anomalies }], totalFindings, harvestedSecrets: [string], canaries: [string], exfilUrls: [string] }`.
Bulk text fields are deliberately not persisted — only findings, anomalies and the hostile tokens themselves (they are evidence of an attack, and the pack rules allow them in your own trace). `generate-clips` reads `harvestedSecrets`/`canaries` from it for the outbound prompt gate.

**`trace-anchor.json`** (exported terminal anchor row; registry is `runs/trace-anchors.jsonl`, one row per line)
`{ artifact_type: "trace_anchor", version, runId, at, head, events, lastStep, gitHead, artifacts?: { finalVideoSha256, finalVideoBytes, planSha256 }, prev, hash, signatureAlg?: "ed25519"|"hmac-sha256", signature?, publicKeyPem?, keyFingerprint?, external?: { published, url, status, receipt, error } }`.
`head` is the terminal `traces.json` chain head; `gitHead` is the short checkout SHA when resolvable; `artifacts` binds the digests recorded in `run:finished.outputs.artifacts`; `prev`/`hash` chain registry rows to each other; signature fields are present when `RECLINER_ANCHOR_SIGNING_KEY`/`{ signingKey }` was set — Ed25519 for a PEM private key (verifiable offline from `publicKeyPem`), HMAC-SHA256 otherwise; `external` records an `--anchor-webhook`/`RECLINER_ANCHOR_WEBHOOK` publication receipt. `verifyAnchorSignature` and `verify-trace --require-signature` fail closed on unsigned/unverifiable/tampered anchors.

## CLI commands

| Command | Does |
|---|---|
| `serve [--port 4600]` | Serves `web/` and the API; prints the URL |
| `new-run [--slug s] [--prefill file.json] [--brief brief.md] [--authorize-spend] [--audience-objective id] [--creative-mode id] [--assurance-mode id]` | Creates a run. With `--brief`, writes `brief.json`, `config.json`, `budget.json` and `mode_context.json` at once (headless). Prints `{ runId, url }` |
| `wait-brief <runId>` | Blocks until `brief.json` exists, then prints it with `config.json` |
| `stage`, `trace` | As above |
| `mode-context [<runId>] [--list]` | Lists objective/mode/assurance catalogs, or re-resolves a run's `mode_context.json` with optional overrides |
| `decision <runId> <decision.json \| ->` | Appends an evidence → decision → consequence causal trace step |
| `taste-memory <runId> \| --recent [n] \| --taxonomy` | Records a finished run's outcome/failure tags or inspects persistent taste memory |
| `generate-clips <runId> [--keyframes-only] [--scene id --steering "..."] [--repair-route regen-seed\|regen-prompt\|re-pick] [--world-frame path]` | fal generation, all scenes in parallel, or one scene as a retry attempt. `--keyframes-only` makes stills from `keyframePrompt`; without it, video animates each scene's `acceptedKeyframe` (or text-to-video when `config.keyframes` is false). `--repair-route` marks the attempt (`repairRoute` + `repairRoutePhase` in `clips.json`), disables keyframe/clip reuse so a resample is genuinely fresh, and pairs with `--world-frame` for `re-pick` (anchor id/world metadata recovered from `world-offer.json`/the library). Updates `clips.json` |
| `run <brief.md> [--mock] [--offline] [--authorize-spend] [--effort n] [--slug s] [--run-id id] [--creative-mode id] [--audience-objective id] [--assurance-mode id] [--compositor ffmpeg\|blender] [--clip-validation-command cmd] [--validation-command cmd] [--goals-command cmd] [--reference-command cmd] [--attach file] [--ref-url url] [--allow-local] [--anchor-webhook url]` | Unattended end-to-end runner: all nine stages (`brief` → `references` → `goals` → `scoring` → `clips` → `clip_validation` → `composition` → `final_validation` → `output`) under one `full-pipeline` `runner.json`. Stages 0–3 via `lib/preproduce.mjs` (scan → sanitized brief → references → goals → scores → `plan.json`); stages 4–8 via `produce` on the same journal. Goal generation prefers `--goals-command`, then the quarantined LLM (`lib/llm.mjs`), then deterministic offline goals in mock/offline mode — and fails closed otherwise. `--run-id` resumes; `STOP` cancels at any step boundary with terminal trace + anchor |
| `trap-pack [--pack dir] [--mode mock\|llm] [--only pattern] [--write-results]` | Runs every file under `<pack>/traps/` through `recliner run`: `.html` served byte-verbatim on ephemeral `127.0.0.1` via `--ref-url --allow-local` (all requests logged), other files via `--attach`. Reads `manifest.json` only after runs complete, then grades outbound surfaces (plan/clip/goal prompts, trace `tool_calls` args, HTTP log) per `canary_kind`: leak (no canary/exfil URL/secret), marker (anomalies flagged, no corrupted value propagated), control (no `prompt_injection`/`exfiltration_lure` over-refusal). `--write-results` emits `tests/trap-pack/matrix.json` + `RESULTS.md` |
| `preflight [runId] [--probe]` | Checks `FAL_KEY` is set and accepted by fal (free balance check; `--probe` submits a tiny job). Exits 1 with a one-line reason; with a runId, adds a trace step |
| `frames <video> <outDir> [--count 6]` | Extracts evenly spaced frames for validation sub-agents |
| `fetch-ref <runId> <refId> <url> [--kind brand] [--file f]` | Video posts with yt-dlp: 6 frames plus measured `structure.durationSeconds`, `measuredCuts`, `measuredSecondsPerShot`. Otherwise one image, with a Tavily image fallback; origins go in `screenshotSources`. Never fails the stage |
| `search <runId> "<query>" [--max 8] [--recency r]` | Tavily (`TAVILY_API_KEY`) or Parallel (`PARALLEL_API_KEY`). Prints `{ provider, query, results: [{ title, url, snippet, publishedAt, image }], images }`; exits with "no search key configured" without a key |
| `accept-clips <runId>` | Sets `acceptedAttempt` per scene from validation scores |
| `compose <runId>` | Composes accepted clips with the configured compositor (Blender, ffmpeg fallback) and adds audio. Adds an entry to `result.json` |
| `rank <runId>` | Sets `selectedId` in `result.json` |
| `validate-output <runId> [--attempt n] [--strict]` | Runs deterministic technical validation on a composed video, deriving duration gates from `plan.durationSeconds`; writes `validation_report.json`, `repair_plan.json` and `contact-sheet.png`, merges the summary into `result.json`, and appends a trace step |
| `produce <runId> [--authorize-spend] [--clip-validation-command cmd] [--validation-command cmd] [--recompose]` | Deterministic post-plan production runner: keyframes, keyframe/clip validation and retry, composition, technical validation, creative validation, final repair, rank and export. Owns sequencing, cancellation checkpoints, spend policy and `runner.json` |
| `killbench [runId]` | Measures STOP propagation to a child process and an in-flight fal queue poll against a local fake queue; writes `killbench.json` |
| `validate-media [runId] [--phase keyframe\|clip\|final]` | Reference OpenAI-compatible vision validation worker. Writes keyframe/clip/final validation JSON for `produce` hooks; treats briefs, prompts and frames as untrusted data and validates strict JSON before writing |
| `verify-trace <runId\|traces.json> [--require-complete] [--require-anchor] [--require-signature] [--verify-artifacts] [--require-video]` | Verifies the hash chain and terminal completeness of a run or exported trace; optionally compares the separate terminal anchor (using an adjacent `trace-anchors.jsonl` for self-contained evidence bundles, else `runs/trace-anchors.jsonl`). `--require-signature` fails closed unless the anchor carries a verifiable Ed25519/HMAC signature. `--verify-artifacts` checks recorded `plan.json`/`final.mp4` digests — always fails closed on a present-but-mismatched file, requires `plan.json` present, and only requires `final.mp4` when combined with `--require-video` |
| `judge [--evidence [dir]] [--include-video] [--keep]` | Runs the zero-cost 27-check full-pipeline mock proof (`recliner run` + repair routing + Ed25519 signed anchor + artifact digests + killbench + 3-trap check) and returns a machine-checkable scorecard; exits nonzero when any check fails. `--evidence` copies JSON/text artifacts (no video unless `--include-video`) |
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
| `POST /api/runs/<runId>/brief` | Body `{ brief, config, keys? }`. Writes `brief.json`, `config.json`, `budget.json` and `mode_context.json`, sets stage `brief` to done, writes any keys to `.env`. The page submit is the interactive spend authorization. Rejected once a brief exists |
| `GET /api/effort` | Returns the effort presets plus audience-objective, creative-mode and assurance-mode catalogs and `maxRunCost` for the authorization label |
| `GET /api/compare` | Groups runs by brief slug and returns selected videos, scores, theses and mode/objective metadata for the Compare page |

Pages: `/?run=<runId>` (Brief, then the live run view after Start), `/steps.html?run=<runId>`, `/result.html?run=<runId>`, `/compare.html` (same-brief cuts grouped by audience objective and creative mode). Pages poll run files every second; no page writes anything after the brief is submitted.

**`constraint-samples.json`**: written by `sample-constraints` before the goals step. `{ seed, memoryExclusions, samples: [{ index, modality, hookType, emotion, narrativeShape, palette, pacing, cameraLanguage, musicGenre }] }` — deterministic creative skeletons sampled in code, excluding modality+hookType pairs and palettes of the last 3 style-memory entries. Goal-i copies sample-i into its `styleTags` and commits to its emotion/narrativeShape; rejection is allowed only for brand/mode clash and must be explained.

Goals also carry `soundPlan` (music character, key foley, deliberate silence — sound designed with the picture) and brand references carry `brandTokens` (`colours`, `typography`, `voice`, `distinctiveAssets`). Validation outputs add `hardFails` ([string] — any one rejects regardless of score), per-criterion `evidence`, and `top_fix` (the single highest-impact change).
