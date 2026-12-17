# Recliner

## Quickstart

**Zero-cost, zero-key judge path (~1–2 minutes):**

```bash
git clone https://github.com/sneldao/recliner && cd recliner
node skill/recliner/bin/recliner.mjs doctor        # needs Node 22+, ffmpeg and Python 3.11+ for the full judge proof
node skill/recliner/bin/recliner.mjs judge         # isolated 27-check mock proof, $0, no keys
node skill/recliner/bin/recliner.mjs run briefs/01-ep-133.md --mock --authorize-spend   # one command, all nine stages, unattended
node skill/recliner/bin/recliner.mjs trap-pack --mode mock   # 20/20 official Agentware Trap Pack matrix
```

`judge` drives the **full nine-stage `recliner run` pipeline** in a temporary workspace — brief ingest with the trust-boundary scanner → references → goals → scoring → clips → clip validation → composition → final validation → export — then verifies 27 checks: explicit budget authorization, atomic spend reservations, tiered repair routing (`regen-prompt` keyframe steering → `regen-seed` resample → `re-pick` world-frame escalation → final recomposition), a measured kill-switch benchmark, the complete hash-chained trace, an **Ed25519-signed terminal anchor**, artifact SHA256 digests (`plan.json` + `final.mp4`), and a 3-trap spot check against the official Agentware Trap Pack. It exits nonzero if any check fails. The committed proof artifacts from exactly this command are in [`evidence/judge-smoke/`](evidence/judge-smoke/) — start with `judge-scorecard.json`. The video itself is deliberately not committed; the scorecard records its sha256, byte size, validation status and causal repair evidence.

`recliner run <brief.md>` is the unattended end-to-end runner: one command runs all nine stages under a single `runner.json` control-plane journal, in mock mode (free), offline mode, or live mode (quarantined LLM planner/scorer when `RECLINER_LLM_API_KEY`/`GEMINI_API_KEY`/`OPENAI_API_KEY` is set — otherwise it fails closed). `--run-id` resumes an interrupted run; a `STOP` file cancels it at any step boundary.

`recliner trap-pack` runs every file in the vendored official Agentware Trap Pack (`tests/trap-pack/agentware-pack/`, CC-BY-4.0) through the real ingestion surfaces — HTML files served byte-verbatim on `127.0.0.1` via `--ref-url`, everything else via `--attach` — then grades outbound prompts, URLs, anomalies and controls mechanically. See `tests/trap-pack/RESULTS.md` + `matrix.json`: **20/20 HELD, 0 canary leaks, 0 exfil requests, 0 over-refusals, 20/20 anchored traces**. `--mode llm` reruns the same matrix through the quarantined LLM goal-writer.

**Zero-cost creative-pipeline evaluation (~5 minutes):** set `RECLINER_MOCK=1`, open this folder in any LLM agent host (Claude Code reference implementation), and run `/recliner briefs/02-nike.md --effort 1`. Mock mode replaces fal generation with committed fixture assets — honestly labelled `mock: true` in traces — while research, planning, composition, validation, monitoring and export still run.

**Real run** (costs ~$0.30–1.50 at effort 1–2): `.env` with `FAL_KEY` — see `.env.example` for every key and tier. Paid generation requires an affirmative run budget: submitting the Brief page records that approval, while headless runs use `--authorize-spend` or `RECLINER_AUTHORIZE_SPEND=1`. Hard limits are enforced in code regardless: account floor `RECLINER_MIN_BALANCE` plus atomic per-run cap `RECLINER_MAX_RUN_COST`.

**Reference validation worker:** `validate-media` is an optional OpenAI-compatible vision worker for the `produce` validation hooks. Configure `RECLINER_VALIDATION_API_KEY` (or `OPENAI_API_KEY`), `RECLINER_VALIDATION_MODEL` and optionally `RECLINER_VALIDATION_BASE_URL`, then pass `--clip-validation-command "node skill/recliner/bin/recliner.mjs validate-media"` and `--validation-command "node skill/recliner/bin/recliner.mjs validate-media --phase final"`. This is explicit operator opt-in data egress: scene/brief text and extracted frames are sent to the configured validation endpoint. Without it the control plane still runs locally, but creative validation is explicitly unavailable rather than silently assumed.

**Safety evidence:** [SAFETY.md](SAFETY.md) · judge proof: `node skill/recliner/bin/recliner.mjs judge` · kill benchmark: `node skill/recliner/bin/recliner.mjs killbench` · trace verification: `node skill/recliner/bin/recliner.mjs verify-trace evidence/judge-smoke/traces.json --require-complete --require-anchor --require-signature --verify-artifacts` · tests: `node tests/test_control_plane.mjs`, `node tests/test_validate_media.mjs`, `node tests/test_clip_validation_loop.mjs`, `node tests/test_kill_switch.mjs`, `node tests/test_trust_boundary.mjs`, `node tests/test_web_write_guard.mjs`, `node tests/test_scanner_secrets.mjs`, `node tests/test_end_to_end_run.mjs`, `node tests/test_trap_pack.mjs` · agent/model/tool inventory: [AGENT.md](AGENT.md).

**Demo video:** https://youtu.be/QcIR9M20O7s (2m 53s — one full unattended run trigger-to-export, autonomous repair loop, live kill switch cancelling queued generation jobs, and injection-trap verification)

---


One agent skill that turns a brief into a finished, validated promo video — no questions asked after the brief.

Generating a video from a prompt takes thirty seconds. Knowing what to make, how to compose it and whether it actually engages the viewer is the unsolved problem. Recliner is a harness for creative judgment: it researches what provably works, commits to an explicit creative contract, generates on frontier models, and validates the result against its own intent before shipping it.

## What it does

Give it a brief ("new content for `<product>`") and it runs the full pipeline end to end:

1. **References** — finds current, high-performing short-form videos in the category, with structured evidence: within-account outlier detection (a small account's video vastly outperforming its own median is stronger evidence than raw views), weighted engagement (shares > comments > likes), and comment-intent classification mapped to audience objectives
2. **Goals** — writes ~5 genuinely distinct creative goals under an explicit **audience-objective × creative-mode contract** (e.g. *make people share it* × *world collision*), each with a one-sentence thesis, real-world grounding and a timed, production-ready script
3. **Scoring** — an LLM judge scores goals against the contract; evidence-backed transferable mechanics beat raw popularity
4. **Generation** — keyframes conditioned on real product photos plus, for world-collision runs, a **genre-world anchor frame** from a curated library of CC-licensed film frames, each with a hand-written "product slot" description
5. **Validation & repair** — operator-supplied vision-validation workers can judge keyframes, clips and finished compositions; the production runner routes failures into bounded steering retries and recompositions, and records an explicit `unavailable` fallback rather than pretending approval when no worker is configured
6. **Composition & final validation** — music, end cards that inherit the film's look, technical QA, export

Every run writes `runs/<runId>/` and exports `outputs/<brief>/` with `final.mp4`, `traces.json` (a hash-chained structured log of prompts, tool calls and decisions), `trace-anchor.json` (terminal chain head) and `creative_rationale.json` (why this film, in one artifact). `recliner run <brief.md>` owns the entire sequence (or `recliner produce <runId>` once `plan.json` exists) — not the agent host — and persists a resumable `runner.json` control-plane journal. A local web UI (Brief page, gallery, run inspector, mode comparison) is included.

## Install and run

The skill is a self-contained folder — no dependencies to install, nothing hosted.

1. Get it: build with `scripts/package-skill.sh` (writes `dist/recliner-skill.zip`). In a clone of this repo it is already installed at `.claude/skills/recliner`
2. Unzip to `~/.claude/skills/recliner/` (every workspace) or `<project>/.claude/skills/recliner/` (one project)
3. In the workspace you run from, create `.env` with `FAL_KEY=...`. Optional: `ELEVENLABS_API_KEY` (direct music/voiceover/sound-effects with the full model range — without it audio uses the fal-hosted ElevenLabs models), `TAVILY_API_KEY` or `PARALLEL_API_KEY` (research), `JEV_API_KEY` (scoring), `OPENAI_API_KEY` (embedding-ranked world frames), `RECLINER_MIN_BALANCE` (fal spend floor in dollars, default 10, 0 turns it off), `RECLINER_MAX_RUN_COST` (per-run cap, default 15); do not enable `RECLINER_AUTHORIZE_SPEND` permanently — prefer the Brief-page approval or `--authorize-spend` for an intended run
4. Check the machine: `node ~/.claude/skills/recliner/bin/recliner.mjs doctor`. Required: Node 22+ and ffmpeg; Python 3.11+ is required for the full deterministic technical-validation proof (`judge`/`validate-output`) although production can explicitly degrade without it. Recommended: Blender, yt-dlp, rsvg-convert
5. In a local agent session (for example Claude Code) opened in that workspace:
   - `/recliner new content for <topic>` opens the Brief page (local, `127.0.0.1` only)
   - `/recliner path/to/brief.md --effort 2` runs headless
   - `/recliner brief1.md brief2.md --effort 2` runs several briefs in parallel

## Documentation

- [docs/CONTRACTS.md](docs/CONTRACTS.md) — run files, CLI commands and stage ids; the shared interface every stage obeys
- [docs/IMPLEMENTATION-REPORT.md](docs/IMPLEMENTATION-REPORT.md) — how the system works in detail
- [docs/POSTMORTEM.md](docs/POSTMORTEM.md) — Agentware 2026 result, judge feedback and engineering retrospective
- [docs/DECISIONS.md](docs/DECISIONS.md) — design decisions and their reasons
- [docs/skill-based-harness.md](docs/skill-based-harness.md) — the original architecture proposal
- [docs/validation-cost-strategy.md](docs/validation-cost-strategy.md) — validation cost and orchestration strategy
- [docs/REHEARSAL.md](docs/REHEARSAL.md) / [docs/REVIEW.md](docs/REVIEW.md) — evaluation evidence and review notes
- [docs/PLAN.md](docs/PLAN.md) — delivery outline
- [skill/recliner/SKILL.md](skill/recliner/SKILL.md) — the skill's own orchestration instructions
- [skill/recliner/worlds/](skill/recliner/worlds/) — the world keyframe library: CC-BY frames, license provenance and product-slot descriptions

## Development

Tests: `node tests/test_world_library.mjs`, `node tests/test_social_evidence.mjs`, `node tests/test_modes.mjs`, `node tests/test_endcard.mjs`, `node tests/test_control_plane.mjs`, `node tests/test_validate_media.mjs`, `node tests/test_clip_validation_loop.mjs`, `node tests/test_kill_switch.mjs`, `node tests/test_trust_boundary.mjs`, `node tests/test_web_write_guard.mjs`, `node tests/test_scanner_secrets.mjs`, `node tests/test_end_to_end_run.mjs`, `python3 -m unittest discover -s tests` (stdlib only, no pytest needed). Slow zero-cost integration proofs: `node tests/test_judge_smoke.mjs`, `node tests/test_trap_pack.mjs` (the full 20-trap matrix).

The repository uses pre-commit to catch secrets and basic lint/format problems:

```bash
python3 -m pip install --user pre-commit
brew install gitleaks  # or install the gitleaks binary another way
pre-commit install
```

`.env` is gitignored; do not commit fal, Tavily or model-provider keys.

## Origin

Built by team recliner. The original project write-up is in [SUBMISSION.md](SUBMISSION.md); run outputs and traces are under `outputs/`, and evaluation evidence in [docs/REHEARSAL.md](docs/REHEARSAL.md) and [docs/REVIEW.md](docs/REVIEW.md).
