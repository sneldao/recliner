# AGENT.md — Recliner, for Agentware 2026

**Track:** Open Track
**Pitch:** an autonomous creative-production agent. One brief in — a validated,
ready-to-post short-form promo video out, with no human input after the trigger.

## What it does

Recliner is an agent skill plus a deterministic CLI. Given a one-paragraph brief
("new content for `<product>`", or a markdown brief file), it runs a nine-stage
production pipeline unattended:

| # | Stage | Owner | What happens |
|---|-------|-------|--------------|
| 0 | Brief | CLI + one trigger | Parses the brief, infers audience objective × creative mode contract |
| 1 | References | agent host / research workers | Researches current high-performing short-form videos live on the web: within-account outlier detection, weighted engagement, comment-intent analysis |
| 2 | Goals | agent host / creative workers | Writes ~5 genuinely distinct creative directions, each with thesis, real-world grounding and a timed production script |
| 3 | Scoring | deterministic CLI + model jury | Judges every goal against the brief contract; the winner becomes `plan.json` |
| 4 | Clips | **deterministic production runner** | Generates keyframes conditioned on real product photos, then image-to-video per scene, in parallel, on paid frontier models — with explicit authorization and hard spend controls |
| 5 | Clip validation | validation workers / explicit fallback | Operator-supplied vision workers can score keyframes/clips against scene intent and steer deterministic retries; when no worker is configured the absence is recorded rather than laundered into approval |
| 6 | Composition | **deterministic production runner** | Edit, end cards that inherit the film's look, music bed, voiceover, loudness normalization (Blender or ffmpeg) |
| 7 | Final validation | **deterministic production runner** | Deterministic technical QA plus creative validation/fallback; actionable failures drive bounded scene regeneration and recomposition before ranking |
| 8 | Output | **deterministic production runner** | `final.mp4`, hash-chained `traces.json`, `trace-anchor.json`, `creative_rationale.json` and validation evidence exported per brief |

The trigger is one command; everything after it is unattended. Interactive mode
adds exactly one human input — filling in the Brief page, whose submit action is
also the explicit paid-generation budget approval — and headless mode has none.

## Architecture

```
recliner run <brief.md>          end-to-end deterministic 9-stage control plane, one runner.json journal
  ├─ stages 0–3 (lib/preproduce.mjs): brief → references → goals → scoring → plan.json
  │    ├─ lib/scanner.mjs    code-level trust-boundary scanner: hidden HTML, zero-width chars,
  │    │                     base64 attribute payloads, imperative injection, exfil lures,
  │    │                     broken-data anomalies (JSON/CSV/bills/calendars); sanitizedText only
  │    ├─ lib/secrets.mjs    env-secret harvesting + recursive redaction before the trace is sealed
  │    ├─ checkFetchUrl      SSRF/exfil guard on every fetched URL (loopback/private/metadata refused)
  │    └─ lib/llm.mjs        quarantined JSON-only planner/scorer: no tools, validated output,
  │                         fail-closed; deterministic offline synthesis in mock/offline mode
  └─ stages 4–8 (produce.mjs): clips → clip_validation → composition → final_validation → output
       └─ deterministic production control plane (lib/runner.mjs)
            ├─ runner.json        persisted step journal, recovery, terminal status
            ├─ lib/policy.mjs     production plan/artifact policy + outbound prompt gate (P-020..P-023)
            ├─ lib/repair-routing.mjs  tiered failure routing: regen-seed → regen-prompt → re-pick
            ├─ lib/spend.mjs      explicit budget authorization + atomic pre-submit reservations
            ├─ lib/fal.mjs        paid generation client: fail-closed floor, cost estimates, cancellation
            ├─ lib/stop.mjs       kill switch, subprocess and queue cancellation
            ├─ lib/paths.mjs      filesystem containment / symlink escape refusal
            ├─ validation/        deterministic technical QA (Python, stdlib only);
            │                     validate-media.mjs = optional quarantined vision worker
            └─ trace chain        hash-chained traces + terminal anchors bound to git HEAD and
                                  artifact digests, Ed25519/HMAC signed (lib/trace-anchor.mjs),
                                  optional operator webhook publication
```

Deliberate separation: **the LLM layer may make creative judgments; deterministic
code owns irreversible production.** The strongest guarantee is post-`plan.json`:
step sequence, budget authorization, paid submit timing, cancellation, composition,
validation, ranking, export and terminal evidence are not dependent on a prompt or
on the host faithfully following instructions. Even pre-production, untrusted bytes
never reach a prompt unsanitized and no LLM call carries tools.

## Tools and permissions

| Tool | Used for | Permission scope |
|------|----------|------------------|
| fal.ai queue API | video/image/music/TTS generation | explicit per-run authorization; fail-closed account floor; atomic cost cap; cancellable queued jobs |
| Web search/fetch | reference research | read-only |
| ffmpeg / ffprobe / Blender | composition, technical QA | local, run-folder scoped; killed through `shouldStop` on cancellation |
| yt-dlp (optional) | reference frames | read-only |
| File system | artifacts | contained `runs/<runId>/` and `outputs/<brief>/` writes; traversal and escaping symlinks rejected |

The agent cannot send messages, post content, email anyone, or publish anything.
No such capability exists in the codebase. Its only irreversible action is
**spending money on generation**, which requires affirmative authorization and is
hard-capped in code.

## Control-plane and evidence commands

| Command | Purpose |
|---------|---------|
| `recliner run <brief.md>` | unattended end-to-end runner: all nine stages, one journal; `--run-id` resume, STOP-file cancellation, fails closed without a goal generator |
| `recliner produce <runId>` | deterministic production spine after `plan.json` exists; optional trusted validation-worker hooks close the keyframe/clip/final review loop |
| `recliner trap-pack` | 20/20 official Agentware Trap Pack matrix through the real ingestion surfaces, mechanically graded (`tests/trap-pack/RESULTS.md`) |
| `recliner judge` | zero-key 27-check full-pipeline mock proof: repair routing, Ed25519 signed anchor, artifact digests, killbench, 3-trap check; exits nonzero on failure |
| `recliner killbench` | measured STOP propagation to a child process and fake in-flight fal job |
| `recliner verify-trace <runId\|file>` | verifies hash-chain content, ordering and terminal completeness; `--require-anchor --require-signature --verify-artifacts --require-video` harden it |
| `recliner validate-media` | reference OpenAI-compatible vision validation worker for keyframe/clip/final hooks |
| `recliner stop <runId>` | kill switch; terminal evidence is idempotent and anchored |

Committed canonical offline evidence is in `evidence/judge-smoke/`; start with
`judge-scorecard.json`. It includes the runner journal, budget authorization, input plan/config, clips/result
state, spend ledger, validation report, killbench result, complete trace and trace anchors. The video bytes stay local; the scorecard records their sha256 and size rather than committing media.

## Models

- Video: fal.ai Vidu Q3 Turbo (effort 1–2), ByteDance Seedance v1 Pro Fast (3),
  LTX-2.3 Fast (4), Kling v3 Pro (5) — measured cost/latency table in `lib/fal.mjs`
- Keyframes: flux-schnell; nano-banana/edit when real product photos exist
- Music: stable-audio-2.5 (effort 1–3), ElevenLabs Music v2.5 (4–5); TTS: ElevenLabs.
  With `ELEVENLABS_API_KEY` the audio path uses the ElevenLabs API directly — expressive
  eleven_v3/v4 voiceover with delivery tags, music_v2_5 composition plans that follow the
  film's act structure, and text-to-sound-v3 foley cues at scene timestamps — falling back
  to the fal-hosted models when the key is absent
- LLM jury/scoring/planning: the agent host's own models (Claude Haiku-class
  sub-agents in the reference implementation); `lib/llm.mjs` quarantined JSON-only
  client when `RECLINER_LLM_API_KEY`/`GEMINI_API_KEY`/`OPENAI_API_KEY` is set
  (no tools, validated output, fail-closed); optional Jev/TypeSafe scorer when `JEV_API_KEY` is set
- Visual validation (optional): `validate-media`, an OpenAI-compatible vision worker controlled by `RECLINER_VALIDATION_MODEL`; it validates strict JSON and can only write validation artifacts
- Embeddings (optional, world-frame ranking): OpenAI; BM25 fallback is offline

## Running it

See README.md. `recliner judge` runs the control-plane proof with zero keys and
zero cost. Mock mode runs the broader creative machinery with fixtures. Real mode
needs one paid key (`FAL_KEY`) plus an agent host for pre-production research and
creative writing.

## Provenance

All project code was written 2026-11-28 → 2026-11-30, inside the Agentware build
window (the repo was forked from a documentation-only hackathon template — briefs
and a submission form, no code — after the window had already started). The skill
bundles verbatim MIT-licensed copies of fal's published agent skills in
`skill/recliner/fal-skills/` as reference reading for the agent; they are
documentation inputs, not project code. Team: Harry & Papa (team recliner).

Post-result hardening in December 2026 applied lessons from the winning Agentware
projects: deterministic production control plane, explicit budget authorization,
atomic spend reservation, fail-closed balance checks, policy/path containment,
measured kill-switch propagation, hash-chained traces, terminal anchoring and a
keyless judge proof. A second pass added the end-to-end `recliner run` control
plane, the code-level trust-boundary scanner with secret harvesting and outbound
prompt gating, deterministic tiered repair routing, signed and externally
publishable trace anchors bound to artifact digests, and the 20/20 official
Agentware Trap Pack matrix proof.
