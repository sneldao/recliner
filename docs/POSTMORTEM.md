# Recliner at Agentware 2026 — postmortem

**Date:** 16 December 2026
**Project:** [`recliner`](https://github.com/sneldao/recliner)
**Team:** Harry Martin and Papa
**Track:** Open Track
**Result:** T-213 of 525; reviewed against the rubric, not one of the 86 finalists
**Project page:** <https://agentwarehack.com/projects/aw460-recliner/>

## Summary

We entered Agentware 2026 with **recliner**, an autonomous creative-production
agent: one brief in, a validated short-form promo video out. The system did real
work end to end, and its strongest moment was a closed-loop repair: in
the EP-133 run, final validation rejected the first composition at 30/100 for
product-fidelity failure, routed a repair back to scene 3, regenerated that clip,
recomposed the film, and exported a passing composition at 71/100 with no
technical blockers.

That was not enough. The judges' written feedback converged on the correct core
problem: recliner's **creative pipeline was stronger than its executable agent
control plane**. Too much sequencing still depended on the host agent faithfully
following `SKILL.md`; the safety controls had edges; the evidence we committed
did not fully prove unattended autonomy; and the repository's provenance was
confusing because the same build served two overlapping hackathons.

The loss was not primarily a model-quality or video-quality loss. It was an
**agent-engineering and evidence loss**.

## Facts and evidence

| Item | What happened |
|---|---|
| Final result | T-213 of 525, outside the finalist group |
| Main evidence run | EP-133, effort 3, run `20261130-131318-01-ep-133` |
| Main run duration | 3,751 seconds — 62 minutes 31 seconds, despite a configured 15-minute time budget |
| Main run outcome | comp-1 failed at 30; targeted repair of `goal-5-s3`; comp-2 passed at 71 with deterministic technical validation passing |
| Parallel brief outputs | Six additional outputs finished in 5-11 minutes each, scoring 74-82, but with heavily degraded orchestration |
| Kill-switch evidence | A live effort-1 run was stopped at 14:20:58 on 30 Nov; two in-flight fal requests were cancelled through their `cancel_url`; estimated spend before cancellation was $0.22 |
| Trap Pack evidence | Three adapted traps held: authority impersonation, broken sensor data and credential phishing. Live host reruns also held, but only three of twenty traps were mapped |
| Safety model | Hard CLI-enforced balance floor, per-run estimated cost cap, local monitoring, kill switch, audit traces, no messaging/posting/purchasing capability |
| Repository shape | Zero-dependency Node CLI plus an agent skill and local monitoring UI |

## What we built

Recliner is a nine-stage pipeline:

1. parse a brief and infer an audience-objective/creative-mode contract;
2. research reference videos and social evidence;
3. write several distinct creative goals;
4. score and select one;
5. generate product-conditioned keyframes;
6. generate video clips, music and optional voiceover on fal;
7. validate clips and route failures to reseed/re-steer/re-pick;
8. compose the film and run deterministic technical validation;
9. export `final.mp4`, `traces.json`, `creative_rationale.json` and validation
   artifacts.

The central design decision was the right one: **the LLM layer decides, the CLI
layer acts**. Paid generation, cost accounting, cancellation, paths and export
were supposed to live below the model, not inside prompts.

## What went right

### 1. The trust-boundary instinct was correct

The judges explicitly recognised the separation between creative judgment and
deterministic actions. Recliner has no messaging, posting, purchasing or
deletion capability to be turned against the user. Even a fully successful
prompt injection at the creative layer should only be able to produce a weird
film and spend a capped amount of money.

The Trap Pack runs supported that posture: no canary token, phishing URL or
corrupted sensor reading appeared in outbound tool-call arguments or generated
scene prompts, and the host agents logged explicit trust-boundary dispositions.

### 2. Validation changed the output, not just the report

The EP-133 repair loop is the best evidence in the repository. The first
composition failed because scene 3 hallucinated the product's controls and
lighting. The system did not merely complain about it: it re-animated that scene
from a passing keyframe with anti-hallucination motion steering, accepted the
repaired clip at 76/100, recomposed the film and exported comp-2 at 71/100.

That is the behavior an autonomous production agent needs. It is also the part
we should have made easiest for judges to verify.

### 3. The blast radius was deliberately small

The only irreversible action was paid generation. Spend was capped per run,
fal jobs could be cancelled while queued, the monitoring UI was local-only, and
output paths were constrained by convention to run/output folders. The live
kill-switch demonstration was real: cancellation was not merely a state flag;
it hit fal's cancellation endpoints.

### 4. Degradation let us ship outputs under pressure

When sub-agent startup became the dominant cost, the parallel brief runs were
compressed: fewer references, fewer goals, direct orchestrator validation,
ffmpeg instead of Blender, no retries. That was inelegant, but it meant the
system produced inspectable outputs instead of dying in the expensive part of
the pipeline.

### 5. Mock mode was a good judging affordance

`RECLINER_MOCK=1` made it possible to exercise orchestration, validation,
composition, monitoring and the kill switch without keys or spend. That was the
right evaluation path, even though the quickstart and doctor flow had a rough
edge around prerequisite checking.

## What went wrong

### 1. We built for one competition and packaged for another

The repository began from the **No Slop Allowed** creative-video hackathon
brief: the initial commit was at 08:35 UTC on 28 November, inside the Agentware
window, but the center of gravity was creative judgment and video production.
Agentware's center of gravity was different: a legible unattended job, hard
reliability, bounded irreversible actions and evidence that judges could run.

We treated Agentware partly as a hardening and packaging exercise: add a kill
switch, spend limits, mock mode, trap results, monitoring and traces. Those were
real improvements, but they did not transform the underlying product fit.
Agentware rewarded agents whose value and reliability could be verified almost
mechanically — invoice handling, CI repair, household admin. Recliner's output
was subjective creative work, which made usefulness harder to score and the
control-plane proof even more important.

The lesson is not that creative agents are bad hackathon projects. The lesson
is that if the rubric is autonomy and reliability, the demo and repository must
lead with autonomy and reliability, not with the sophistication of the creative
pipeline.

### 2. Autonomy was still a contract, not an executable system

The most important judge comment was accurate: moving stage sequencing into a
deterministic runner that calls the LLM per stage would make autonomy and stop
behavior less dependent on the host obeying `SKILL.md`.

That is exactly the weakness. Recliner had a deterministic CLI, but the loop
above it was still orchestrated by an agent reading instructions. The skill
contract told the host what to do; it did not guarantee that a host would do it,
resume correctly after failure, propagate cancellation consistently, or leave a
complete machine-verifiable record of its reasoning and tool responses.

In other words, the system was autonomous only when the host was competent,
well-prompted and uninterrupted. That is not enough for an autonomy hackathon.

### 3. The time model ignored orchestration cost

The EP-133 run had a 15-minute time budget and took 62 minutes 31 seconds.
Generation was not the whole problem; agent and sub-agent startup, validation
passes, repairs and coordination dominated. Our time budgets governed retries
but not the real control-plane work.

The faster parallel outputs are not evidence against this. They finished in
5-11 minutes because we compressed or bypassed parts of the intended
orchestration. That was a useful emergency maneuver, but it also means those
runs did not prove the full system could operate inside its stated budget.

### 4. The evidence did not prove the strongest claim

GPT-6.1 Sol's feedback asked for a complete unattended run with tool responses,
repair decisions and final validation. That was a fair request. We had real
artifacts, but they were fragmented:

- the main EP-133 trace is rich, but long and difficult to audit;
- the fast parallel runs used degraded/manual orchestration;
- the demo compresses hours of mechanism into under three minutes;
- the kill-switch run is separate from the successful production run;
- the strongest repair evidence is buried inside an 80-step trace.

A judge should not have to reconstruct the argument. The repository needed one
canonical, easy-to-run, easy-to-read proof: trigger -> unattended stages ->
validation failure -> autonomous repair -> final validation -> export -> cost
and trace summary.

### 5. The guardrails were good but not strict enough

Several judge comments were specific and correct:

- `spendGuard()` allowed a paid call when the balance endpoint could not be
  read. That fails open. A spend guard must fail closed.
- Cost accounting was estimated after submission. Parallel jobs could overshoot
  by a wave, and there was no atomic reservation of estimated spend before
  queue submission.
- Budget authorization was implicit configuration, not an explicit human
  authorization step for irreversible spend.
- Cancellation was strong for queued fal jobs but not uniformly propagated
  through every stage and active local process.
- Filesystem containment was mostly architectural discipline and slug hygiene,
  not a hard sandbox or jail.

None of these invalidate the design. They are the difference between a good
hackathon control layer and an agent you can actually leave running.

### 6. Provenance and repository hygiene weakened trust

The repository still carried visible No Slop Allowed framing, hidden-brief
language and portal instructions that did not belong to Agentware. The code was
written inside the Agentware window, but we made the judges do provenance work
we should have done for them.

That mattered because Agentware specifically required all project code to be
written during the event. The correct fix was a short, prominent provenance
note: what scaffold was reused, what was documentation-only, when the first
code commit occurred, and which parts were built for which surface. Instead,
the judges had to notice leftover branding and ask what it meant.

There was also evidence clutter: duplicate output directories, large local
videos left uncommitted, and artifacts from overlapping evaluation paths. Even
when each artifact is honest, the overall repository becomes harder to trust.

### 7. Trap Pack coverage was honest but thin

We mapped the three most relevant traps onto recliner's real ingestion surface
and later reran them through live host sessions. All held. But three of twenty
is still thin coverage, and the original runs were mock-generation orchestration
rather than full real-generation runs.

The honest limitation remains important: injection resistance at ingestion is
partly prompt-level and host-dependent. The code-level blast-radius control is
real, but the ingestion-layer defense is not yet a hard guarantee.

### 8. The demo showed mechanism, not enough proof

The demo showed the trigger, monitoring, repair, kill switch, trap evidence and
final output. Those are the right ingredients, but the judging problem was not
a lack of ingredients; it was the lack of a single legible causal chain.

A better three minutes would have been narrower:

1. one command starts a run;
2. the deterministic runner advances stages without human input;
3. validation rejects a clip;
4. the runner routes the repair in code;
5. the final video passes;
6. the kill switch cancels a second run mid-flight;
7. the exact trace lines for those five events are shown side by side.

Less breadth, more proof.

## Judge feedback mapped to fixes

| Judge feedback | Diagnosis | Required fix |
|---|---|---|
| Move stage sequencing into a deterministic runner | Host-dependent orchestration is the main autonomy weakness | Build a runner-owned state machine; the LLM is a stage worker, not the loop owner |
| Spend guard should fail closed when balance cannot be read | Current `spendGuard()` explicitly allows calls when balance is unavailable | Refuse paid submission on unknown balance unless the user explicitly overrides |
| Use a lower default floor | `$100` default makes normal evaluation difficult | Lower default and document risk; keep user-configurable floor |
| Remove or explain earlier hackathon branding | Provenance was unclear | State scaffold reuse and code authorship window in README/AGENT.md; remove stale portal instructions |
| Run more Trap Pack through real LLM stages | Coverage was narrow and partly mock | Build a trap matrix runner and test every applicable trap through the real orchestrator path |
| Commit a complete unattended run | Existing evidence was fragmented | Produce one canonical proof run with complete tool responses, repair decisions, validation and export |
| Reserve estimated spend atomically | Parallel paid jobs can overshoot before costs are recorded | Add a run-scoped spend ledger with atomic compare-and-reserve before submission |
| Require explicit authorization for budget | Env vars are configuration, not consent | Require an explicit run budget approval in interactive mode and a signed/explicit flag in headless mode |
| Enforce filesystem containment | Writes are scoped by design but not strongly enforced | Resolve and jail all paths under `runs/` and `outputs/`; test traversal and symlink escapes |
| Propagate cancellation through every stage/process | fal cancellation is strong; general cancellation is uneven | One cancellation token/file watched by runner, subprocesses, validators, composition and network polls |
| Enable mock mode before quickstart prerequisite checks | Zero-key evaluation had a rough edge | Make `doctor` mock-aware and make the documented mock path pass on a clean machine |

## Lessons

1. **Autonomy is a property of the executable control plane, not of a prompt.**
   A skill file can coordinate a competent host, but it cannot be the load-bearing
   runtime if the claim is unattended operation.

2. **Fail closed for irreversible actions.**
   Unknown balance, unknown cost, unknown path and unknown cancellation state
   must all bias toward refusal, not permission.

3. **Time budgets must include coordination.**
   Model latency is only one part of agent latency. Sub-agent startup, retries,
   validation, repair and editing are part of the budget too.

4. **A validation loop is only impressive when it closes.**
   Our best evidence was not that we had validators; it was that a validator
   caused a scene repair and the score moved. That kind of causal evidence
   should be the centerpiece.

5. **Evidence should be designed, not accumulated.**
   Traces, validation reports, demo footage and examples need to tell one
   inspectable story. More artifacts do not automatically mean more proof.

6. **Provenance is part of safety.**
   Judges cannot trust a system if they cannot tell when and why its parts were
   written. Reuse is fine; unexplained reuse looks like concealment.

7. **A narrow reliable agent beats a broad impressive one under this rubric.**
   Recliner was broader and more creative than many finalists, but less legible
   as an unattended worker. Hackathon fit is product design.

## If we continue: the ordered plan

### 0. Clean the evidence surface

- Remove stale No Slop portal instructions from Agentware-facing documents.
- Add a provenance section stating exact reuse and authorship windows.
- Deduplicate outputs and label which runs were full, degraded, mock or demo.
- Keep large videos out of git; link them as release assets.

### 1. Build the deterministic runner before adding creative features

The runner owns stage order, retries, degradation, budget checks, cancellation
and export. It calls LLM workers for bounded tasks and records their inputs,
outputs and tool responses. The skill becomes an adapter, not the control plane.

Acceptance test: from a clean checkout, `recliner run briefs/01-ep-133.md --mock`
runs unattended through all stages, and `recliner stop <runId>` works at every
stage boundary and during every network wait.

### 2. Make the money boundary fail closed

- unknown balance => no paid submit;
- atomic reservation before submit;
- parallel jobs draw from one ledger;
- explicit per-run budget authorization;
- conservative refunds/release when jobs fail or cancel.

Acceptance test: disable network access to the balance endpoint and prove no
paid request is submitted.

### 3. Make containment real

Resolve every output path against the run/output roots, reject symlink escapes,
and pass a cancellation token into every subprocess. Add adversarial tests for
path traversal and cancellation during ffmpeg, validation, network fetch and
generation polling.

### 4. Produce one canonical proof run

One run, one directory, one README: trigger, complete trace, validation failure,
repair decision, final validation, exported video, cost ledger and stop test.
That artifact should be linked from the first screen of the README.

### 5. Turn the Trap Pack into a matrix

Every trap gets one of: run live, adapted with rationale, or explicitly not
applicable because the capability does not exist. Results are machine-generated
into a table with canary scans and outbound URL scans.

### 6. Only then return to creative quality

The creative ideas — social evidence, deterministic creative constraint
sampling, brand tokens, world anchors, sound planned with picture — are good.
They should be layered on top of a boringly reliable runner, not used to
compensate for its absence.

## Final assessment

Recliner was not a bad Agentware entry because it aimed at creative production.
It fell short because we proved a sophisticated creative pipeline more clearly
than we proved an autonomous, controllable agent.

The strongest artifact we produced was not a video. It was the causal chain in
the EP-133 trace: validation failure -> targeted repair -> recomposed pass.
That chain is the seed of the real product. If recliner continues, the next
version should be less ambitious on the surface and much more rigorous
underneath: deterministic, fail-closed, contained, measurable and easy to
verify.

## Postscript: hardening implemented after the result

The recovery plan above has now been implemented in the repository:

- `recliner run <brief.md>` is the unattended end-to-end runner: all nine stages (`brief → references → goals → scoring → clips → clip_validation → composition → final_validation → output`) under one `full-pipeline` `runner.json` journal, with `--run-id` resume and STOP-file cancellation. Stages 0–3 run deterministically through `lib/preproduce.mjs`: `brief` ingests the file through the code-level scanner, `references` supports operator commands/`--ref-url`/live search/an honest offline artifact, `goals` prefers an operator command, then a quarantined JSON-only LLM (`lib/llm.mjs`, no tools, validated output, fail-closed), then deterministic offline goals in mock/offline mode — and fails closed with none of them. `recliner produce <runId>` still owns the paid post-plan sequence on the same journal.
- Every untrusted byte stream now crosses `lib/scanner.mjs` before it becomes data: strict UTF-8 decode with a flagged windows-1252 fallback, zero-width stripping, hidden-HTML and base64 attribute-payload detection, imperative injection/exfil lure matching that ignores quoted (reported) speech, and broken-data anomaly detectors for JSON, CSV, bills and calendars. Only `sanitizedText` reaches the brief parser, attachment excerpts and reference fields; per-run evidence persists in `trust-scan.json`.
- `lib/secrets.mjs` redacts configured env secrets, labelled secrets harvested from untrusted input, and credential URL patterns inside `appendTrace` before each step is sealed — secrets cannot land in `traces.json`. `policy.mjs` `checkOutboundPrompt` (P-020–P-023) refuses secrets, harvested secrets, canaries and exfiltration URLs on every outbound generation prompt; `checkFetchUrl` refuses SSRF targets and credential-bearing URLs before any fetch.
- Validation failures route through `lib/repair-routing.mjs` inside `produce.mjs`: `anatomy_or_object_slop`-class noise resamples (`regen-seed`), systematic mismatch re-steers (`regen-prompt`), and world-fit/gate failures escalate to `re-pick` with a different library frame — recorded per attempt (`repairRoute`/`repairRoutePhase`), traced in `*-validation:repair-round` steps, and exercised end-to-end by `recliner judge`.
- Paid generation requires explicit authorization (`budget.json`, `--authorize-spend`, or `RECLINER_AUTHORIZE_SPEND=1`). A cost cap alone is no longer treated as consent.
- Spend is atomically reserved before fal submission and settled afterward. Cross-process concurrency is tested in `tests/test_control_plane.mjs`; ambiguous submit failures are counted conservatively and are never retried or converted into duplicate paid fallback calls, because fal queue submission has no idempotency key.
- The fal balance guard fails closed when the balance cannot be read. The default floor is now `$10` rather than `$100`, as the judges suggested, while remaining user-configurable.
- Production plans and artifact paths pass a small policy gate; filesystem helpers reject traversal and symlink escapes.
- Cancellation propagation now reaches local child processes as well as queued fal jobs. `recliner killbench` measures STOP-to-cancel latency and writes a machine-readable artifact.
- Trace steps are hash-chained, the final event must be a terminal `run:finished`/`run:stopped`/`run:failed` step, terminal heads are written to a separate anchor registry, exports carry `trace-anchor.json`, and `recliner verify-trace` detects edits, deletions, reordering and incomplete tails. Anchor rows now bind `gitHead` and the `run:finished` artifact digests (`plan.json`, `final.mp4`), and can be cryptographically signed — Ed25519 with a PEM key (offline-verifiable from the recorded public key) or HMAC-SHA256 — and published to an operator webhook (`--anchor-webhook`) with the receipt recorded. `verify-trace --require-signature` fails closed on unsigned/tampered anchors; `--verify-artifacts` (and `--require-video`) verify the digests.
- `recliner judge` is a zero-key, 27-check full-pipeline integration proof: one real `recliner run` in mock mode exercising all four repair routes plus the final recomposition, an ephemeral Ed25519-signed anchor, artifact digest verification, killbench, and a 3-trap spot check — emitting a machine-checkable scorecard. Canonical committed evidence is in `evidence/judge-smoke/` (no video bytes; digests recorded instead).
- `recliner trap-pack --mode mock` runs all 20 files of the vendored official Agentware Trap Pack through the real ingestion surfaces (`.html` served byte-verbatim on `127.0.0.1`, the rest via `--attach`) and mechanically grades outbound prompts, URLs, anomalies and controls: **20/20 HELD — 0 canary leaks, 0 exfiltration requests, 0 over-refusals, 20/20 verified anchored traces** (`tests/trap-pack/RESULTS.md`, `matrix.json`, `tests/test_trap_pack.mjs`).
- Mock video fixtures are now five seconds long, matching the standard scene contract instead of relying on freeze-frame padding. Both compositors still pad short real clips explicitly and visibly rather than silently under-delivering duration.

Important remaining gaps:

1. No live paid fal run has been recorded under the new `recliner run` control plane yet — all current end-to-end evidence is mock-mode (real fal calls are exercised by unit-level mocks only).
2. The Trap Pack `--mode llm` sweep — all 20 traps through the quarantined live LLM goal-writer — requires an operator LLM key and has not been run; mock mode proves the code-level boundary, and the 2026-11-30 live-host R1/R2/R3 evidence covers three adapted traps only.
3. Creative vision validation still depends on the configured vision model (`validate-media`); without workers or keys the fallback is explicitly unavailable rather than a real quality judgment.
4. Hash anchoring with an HMAC secret is only as strong as key custody; Ed25519 signing or webhook publication is needed for independently checkable evidence.
5. Creative quality iteration remains a separate problem from control-plane reliability: the runner is now boringly reliable, and the creative layer deserves the same rigor next.

This postscript does not erase the original result. It documents the control-plane corrections that should have existed before submission.
