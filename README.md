# Recliner

> ## Agentware 2026 — judge quickstart
>
> **Track:** Open Track · **Pitch:** one brief in, a validated short-form promo video out — unattended, with hard spend limits, a kill switch, live monitoring and full decision traces.
>
> **Zero-cost, zero-key evaluation path (~5 minutes):**
>
> ```bash
> git clone https://github.com/sneldao/recliner && cd recliner
> node skill/recliner/bin/recliner.mjs doctor        # needs only Node 22+ and ffmpeg
> export RECLINER_MOCK=1                             # paid generation is fixtured; nothing is spent
> # then open this folder in any LLM agent host (Claude Code reference implementation) and:
> #   /recliner briefs/02-nike.md --effort 1
> ```
>
> Mock mode replaces fal video/image/audio generation with committed fixture assets — honestly labelled `mock: true` in traces. Everything else runs for real: orchestration, composition (ffmpeg/Blender), deterministic validation, monitoring UI, spend tracking, kill switch, export. No key is needed because `doctor` treats `FAL_KEY` as not required in mock mode.
>
> **Without any agent host**, the deterministic spine can be exercised directly; committed evidence of real end-to-end runs (prompts, tool calls, costs, decisions, validation reports) is in `outputs/*/traces.json`, `outputs/*/validation_report.json` and `outputs/*/creative_rationale.json`.
>
> **Real run** (costs ~$0.30–1.50 at effort 1–2): `.env` with `FAL_KEY` — see `.env.example` for every key and tier. Hard spend limits enforced in code regardless: account floor `RECLINER_MIN_BALANCE` and per-run cap `RECLINER_MAX_RUN_COST`.
>
> **Safety evidence:** `SAFETY.md` · kill switch: `recliner stop <runId>` or the red Stop button in the run inspector (`recliner serve`) · tests: `node tests/test_kill_switch.mjs`, `node tests/test_trust_boundary.mjs` · Trap Pack analogues: `tests/trap-pack/` · agent/model/tool inventory: `AGENT.md`.
>
> **Demo video:** https://youtu.be/QcIR9M20O7s (2m 53s — one full unattended Effort 3 run trigger-to-export, autonomous repair loop, live kill switch cancelling queued fal jobs, and 3/3 live-LLM Trap Pack verification)
>
> ---


One agent skill that turns a brief into a finished, validated promo video — no questions asked after the brief.

Generating a video from a prompt takes thirty seconds. Knowing what to make, how to compose it and whether it actually engages the viewer is the unsolved problem. Recliner is a harness for creative judgment: it researches what provably works, commits to an explicit creative contract, generates on frontier models, and validates the result against its own intent before shipping it.

## What it does

Give it a brief ("new content for `<product>`") and it runs the full pipeline end to end:

1. **References** — finds current, high-performing short-form videos in the category, with structured evidence: within-account outlier detection (a small account's video vastly outperforming its own median is stronger evidence than raw views), weighted engagement (shares > comments > likes), and comment-intent classification mapped to audience objectives
2. **Goals** — writes ~5 genuinely distinct creative goals under an explicit **audience-objective × creative-mode contract** (e.g. *make people share it* × *world collision*), each with a one-sentence thesis, real-world grounding and a timed, production-ready script
3. **Scoring** — an LLM judge scores goals against the contract; evidence-backed transferable mechanics beat raw popularity
4. **Generation** — keyframes conditioned on real product photos plus, for world-collision runs, a **genre-world anchor frame** from a curated library of CC-licensed film frames, each with a hand-written "product slot" description
5. **Validation & repair** — every clip and keyframe is judged by a validator sub-agent; failures route deterministically: reseed for random noise, re-steer for systematic mismatch, re-pick a different world frame for fit failures
6. **Composition & final validation** — music, end cards that inherit the film's look, technical QA, export

Every run writes `runs/<runId>/` and exports `outputs/<brief>/` with `final.mp4`, `traces.json` (full structured log of prompts, tool calls and decisions) and `creative_rationale.json` (why this film, in one artifact). A local web UI (Brief page, gallery, run inspector, mode comparison) is included.

## Install and run

The skill is a self-contained folder — no dependencies to install, nothing hosted.

1. Get it: build with `scripts/package-skill.sh` (writes `dist/recliner-skill.zip`). In a clone of this repo it is already installed at `.claude/skills/recliner`
2. Unzip to `~/.claude/skills/recliner/` (every workspace) or `<project>/.claude/skills/recliner/` (one project)
3. In the workspace you run from, create `.env` with `FAL_KEY=...`. Optional: `TAVILY_API_KEY` or `PARALLEL_API_KEY` (research), `JEV_API_KEY` (scoring), `OPENAI_API_KEY` (embedding-ranked world frames), `RECLINER_MIN_BALANCE` (fal spend floor in dollars, default 100, 0 turns it off)
4. Check the machine: `node ~/.claude/skills/recliner/bin/recliner.mjs doctor`. Required: Node 22+ and ffmpeg. Recommended: Blender, yt-dlp, rsvg-convert, Python 3.11+
5. In a local agent session (for example Claude Code) opened in that workspace:
   - `/recliner new content for <topic>` opens the Brief page (local, `127.0.0.1` only)
   - `/recliner path/to/brief.md --effort 2` runs headless
   - `/recliner brief1.md brief2.md --effort 2` runs several briefs in parallel

## Documentation

- [docs/CONTRACTS.md](docs/CONTRACTS.md) — run files, CLI commands and stage ids; the shared interface every stage obeys
- [docs/IMPLEMENTATION-REPORT.md](docs/IMPLEMENTATION-REPORT.md) — how the system works in detail
- [docs/DECISIONS.md](docs/DECISIONS.md) — design decisions and their reasons
- [docs/skill-based-harness.md](docs/skill-based-harness.md) — the original architecture proposal
- [docs/validation-cost-strategy.md](docs/validation-cost-strategy.md) — validation cost and orchestration strategy
- [docs/REHEARSAL.md](docs/REHEARSAL.md) / [docs/REVIEW.md](docs/REVIEW.md) — evaluation evidence and review notes
- [docs/PLAN.md](docs/PLAN.md) — delivery outline
- [skill/recliner/SKILL.md](skill/recliner/SKILL.md) — the skill's own orchestration instructions
- [skill/recliner/worlds/](skill/recliner/worlds/) — the world keyframe library: CC-BY frames, license provenance and product-slot descriptions

## Development

Tests: `node tests/test_world_library.mjs`, `node tests/test_social_evidence.mjs`, `node tests/test_modes.mjs`, `node tests/test_endcard.mjs`, `node tests/test_kill_switch.mjs`, `node tests/test_trust_boundary.mjs`, `python3 -m unittest discover -s tests` (stdlib only, no pytest needed).

The repository uses pre-commit to catch secrets and basic lint/format problems:

```bash
python3 -m pip install --user pre-commit
brew install gitleaks  # or install the gitleaks binary another way
pre-commit install
```

`.env` is gitignored; do not commit fal, Tavily or model-provider keys.

## Origin

Built at the **No Slop Allowed** hackathon (36 Labs × fal, November 2026) by team recliner. The hackathon submission write-up is in [SUBMISSION.md](SUBMISSION.md); hidden-brief outputs and traces are under `outputs/`.
