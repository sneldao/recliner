# Chroma Awards campaign — working document

Deadline: **January 7, 2027** (entries close; season 2, free entry, unlimited entries one per category).
Submission host: submit.chromaawards.com. Rules: chromaawards.com/faq.

## The campaign

Two entries from one production run, plus auto-eligibility for sponsor awards:

| Entry | Prize | Asset |
|---|---|---|
| Ad — Consumer Products | $3,500 pool ($2k first) | the film itself |
| BTS — Advertising | $3,500 pool ($2k first) | 2–4 min "one paragraph in, a finished ad out — what happened in between", cut from the run's traces, repair loops, scorecard and studio UI |
| Sponsor: Kling (incl. *Kling Ad of the Year*) | share of $263,750 | effort 5 = 100% Kling v3 Pro video |
| Sponsor: ElevenLabs | share of same | direct-API music + voiceover + sound effects (account-level evidence, not just model tags) |

Judging 4×25%: Theme/Purpose, Creativity & AI Innovation, Craft/Polish, Sound & Emotional Impact.
The BTS case nobody else can make: an *autonomous* process with hash-chained, verifiable evidence.

## The product: Jejak

Live product, zero IP risk (ours). jejak.base44.app — scan a product, guess what the label
doesn't tell you, reveal the evidence-backed journey and cost split. The emotional spine for a
moving/sentimental ad: *a £120 hoodie crossed six countries; under £3 reached the people who
sewed it*. Never preachy — revelation, not guilt (the product's own constitution).

- Brief: `briefs/10-jejak-chroma.md` — written, format spec: cinematic 16:9, 45–55s
- Reference assets staged: `briefs/jejak-assets/` (field-journal key art, torn receipt, app screenshot, og-image)
- Key brand facts: honest first-person voice, confidence levels never verdicts, cost-per-wear as the quiet anti-waste metric, "What is it really worth?"

## State: ready to run, one blocker

**The exact run command** (once the fal floor is cleared):

```sh
cd /Users/udingethe/Dev/media/recliner/skill/recliner
node bin/recliner.mjs run ../../briefs/10-jejak-chroma.md --effort 5 --aspect-ratio 16:9 \
  --authorize-spend --ref-url https://jejak.base44.app
```

Drive it as operator (the agent host): live reference research in stage 1, then goals/scoring,
then paid generation with the caps binding. Seed extra product images into the run's
`references/` during stage 1-4 so keyframes condition on real brand assets (see "product images"
below). Watch it in the studio UI; the chair reclines.

### Blocker: fal balance

Balance $89.25 vs configured floor `RECLINER_MIN_BALANCE=90` — zero spend possible.
Top up ~$20–25 at fal.ai/dashboard/billing. Nothing else blocks the run.

### Cost estimate (effort 5)

| Item | Est. |
|---|---|
| 6 scenes × 8s Kling v3 Pro 1080p | ~$8.64 |
| Keyframes (nano-banana edit) | ~$0.30 |
| ElevenLabs music v2.5 direct (~50s) | ~$0.15 |
| ElevenLabs v3 voiceover | ~$0.03 |
| ElevenLabs SFX cues | ~$0.06 |
| Validation/repair headroom | ~$1–3 |
| **Total** | **~$10–13, hard-capped at $15** (`RECLINER_MAX_RUN_COST`) |

## ElevenLabs configuration (done, verified 2026-12-17)

- Key `recliner` created on the paid account (110k-credit pay-as-you-go pool), stored in repo `.env`
  as `ELEVENLABS_API_KEY` (tail `1f65`). Scoped: TTS + Music + Sound Effects access, Voices read,
  auto-disable-if-leaked on.
- **Env shadowing trap**: `loadEnv` never overrides an existing `process.env` var. The old
  exhausted free-tier key was exported in `~/.zshrc` AND in the macOS launchctl session
  environment; both removed 2026-12-17 (backup `~/.zshrc.bak-20261217`). If audio ever fails
  with "exceeds your quota of 10000", a stale key is shadowing again — check
  `echo ${ELEVENLABS_API_KEY: -4}` vs the `.env` tail `1f65`.
- Direct-API capabilities wired in `lib/elevenlabs.mjs` / `lib/audio.mjs`:
  - **Voiceover**: ladder `eleven_v3` → `eleven_multilingual_v2` → `eleven_turbo_v2_5` → fal-hosted.
    v3 reads delivery tags (`[softly]`, `[a pause]`) — planners may use them sparingly.
    `ELEVENLABS_TTS_MODEL` overrides the ladder head (e.g. `eleven_v4`).
  - **Music**: `buildCompositionPlan()` turns the plan's musicPrompt + scene timings into a
    music_v2_5 composition plan — sparse intro → build → peak → stripped outro, chunk boundaries
    snapped to scene edges. Falls back: plain prompt → fal-hosted ElevenLabs → stable-audio.
  - **SFX**: `plan.audio.sfx` = up to 3 foley cues `[{ at, text, duration }]` (text-to-sound-v3,
    no fal equivalent — needs the direct key), mixed into the bed at scene timestamps.
  - Costs recorded as conservative dollar estimates in the spend ledger; the run cap binds them.
- Voice casting: `listVoices()` showed 32 voices on the account. Stock `Rachel` is the default;
  for the intimate read, audition library voices in the ElevenLabs UI and pin a raw voice id in
  the goal's `audio.voiceover.voice` if one is clearly better. Optional, not blocking.
- ElevenLabs **music access note**: direct music was verified with a 2-chunk composition-plan
  probe (exact 12.02s output). TTS v3 verified with a `[softly]` probe. SFX verified with a
  1s shutter probe.

## Product images for keyframe conditioning

`--attach` feeds *text* into brief parsing only — image bytes never reach prompts. Keyframe
conditioning flows through `references.json`: the brand reference (`fetch-ref --kind brand`)
auto-fetches og-image + page photos; `plan.productImages` (run-relative paths, max 3) condition
every keyframe via nano-banana/edit. Operator move: after stage 1 completes, copy chosen assets
from `briefs/jejak-assets/` into `runs/<id>/references/brand-*` and list them in the brand
reference's `screenshots` before stage 4 starts.

## After the run

1. Review the film; if a scene offends, the validation/repair loop can regenerate single scenes
   (artifact reuse means no re-spend on good scenes).
2. Cut the BTS piece: traces.json + validation_report.json + repair loops + studio UI screen
   capture + the "Settling in…" moment. Narration can be voiced direct via ElevenLabs (more
   sponsor evidence).
3. Hosting: public YouTube/Vimeo link uploaded from the user's account (submission needs both a
   web-hosted link and a download link).
4. Submit at submit.chromaawards.com — Ad division (Consumer Products) + BTS division; tag Kling
   and ElevenLabs tool usage. Optional extra cheap shots with the same film: Hollywood AI Short
   Film Awards (Jan 11, branded commercial category), AI Cinema Festival Québec (Jan 24).

## Notes

- `--aspect-ratio 16:9` is a real CLI flag (added for this campaign); without it everything
  defaults to 9:16 vertical.
- All campaign work is uncommitted by design; commit when the user asks.
- Mock-mode resume fidelity, zombie-run detection/resume/archive: done and verified — see
  git log / test suites if a new session needs the details.
