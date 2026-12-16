# SAFETY.md — what is enforced in code, not in prompts

Recliner's only irreversible action is **spending money on generation**. It cannot
message anyone, post anything, deploy anything, or publish content — those
capabilities do not exist in the codebase. The LLM layer may make creative
judgments, but paid and filesystem-sensitive actions go through the CLI, where
the controls below are enforced.

## Guardrails

### Explicit budget authorization

A spending cap is treated as a limit, not as permission. Paid generation requires
one of these affirmative authorizations:

1. submitting the Brief page, whose submit UI states the dollar amount being authorized;
2. `recliner new-run --brief ... --authorize-spend` or `recliner produce <runId> --authorize-spend`;
3. `RECLINER_AUTHORIZE_SPEND=1` in the shell for an intentional headless run.

The decision is persisted in `runs/<runId>/budget.json` with scope
`paid fal generation for this run only`. `RECLINER_MAX_RUN_COST` by itself does
**not** authorize spend. Mock mode costs nothing and therefore bypasses this
check, while still exercising the same ledger shape.

### Atomic per-run cost cap

`skill/recliner/lib/spend.mjs` enforces `RECLINER_MAX_RUN_COST` before queue
submission, not after completion:

- `reserveSpend()` adds a conservative reservation under the run's cross-process
  lock before a paid fal job is submitted (even when the optional cap is disabled,
  so in-flight spend remains visible to the account floor and audit ledger);
- parallel scene processes share one `spend.json` ledger, so independent workers
  cannot each read the same stale total and overshoot together;
- `settleSpend()` converts the reservation into committed spend when fal finishes;
- failed submissions are not silently erased: post-submit failures are recorded as
  `failed-after-submit`, cancellations as `cancelled-after-submit`, and ambiguous
  transport failures as `submit-outcome-unknown`;
- because fal queue submission has no idempotency key, ambiguous submit failures are
  never retried or converted into duplicate fallback paid calls for the same asset;
  local non-paid fallbacks may still be used;
- mock generation uses the same reserve/settle path at zero cost so offline evidence
  exercises the real control plane.

`tests/test_control_plane.mjs` includes an eight-process race in which exactly one
worker can reserve 60% of the same cap.

### fal account floor, fail closed

Before every real paid submit, `spendGuard()` reads the fal account balance
(cached for 20 seconds and shared across parallel calls). If the conservative
estimated cost of currently reserved in-flight spend (including this call)
would leave the balance at or below `RECLINER_MIN_BALANCE` (USD, default 10,
0 disables) the call is refused before submission. Parallel workers therefore
share both the per-run cap and the projected account-floor check. If the balance
endpoint is unreadable, paid generation is also refused: the guard fails
closed rather than letting an unchecked spend through. Auth failures (401/403)
stop further paid calls immediately.

### Production policy and filesystem containment

`skill/recliner/lib/policy.mjs` validates model-influenced `plan.json` before paid
generation: scene count, duration bounds, duplicate ids, control characters,
oversized prompt fields and product-image paths. `skill/recliner/lib/paths.mjs`
centralizes path containment and rejects absolute paths, `..` traversal and
symlinks escaping the run/workspace root, including symlinked parent directories of not-yet-created files. The static file server, validation input
resolution, composition inputs and export artifact reads use these checks.

### No destructive surface area

The pipeline writes run artifacts under `runs/<runId>/` and exported deliverables
under `outputs/<brief-slug>/`. It has no send/post/publish/payment capability
outside paid fal generation. Briefs and fetched web content cannot name arbitrary
output paths or override budgets.

## Live monitoring

`recliner serve` (127.0.0.1 only) shows the run as it happens. Mutating API
calls require a custom local-write header, which browser cross-site requests cannot
add without a CORS preflight; the server grants none. This is browser-CSRF
protection, not a boundary against malicious local processes. It shows:

- current stage and human-readable activity, per-stage timing, retry state;
- the inspector (`steps.html`): prompts, tool calls, validation evidence,
  decisions and raw traces;
- live estimated spend, reserved spend and the cap in the run header;
- the deterministic production journal in `runner.json`, including the current
  step, terminal state and interruption/recovery markers.

## Kill switch

One action: `recliner stop <runId>`, the red **Stop run** button, or
`POST /api/runs/<id>/stop`. Enforcement is in code:

1. `runs/<runId>/STOP` is written and never removed by the pipeline.
2. `poll()` cancels queued fal jobs through their `cancel_url` instead of letting
   them run and bill.
3. Jobs not yet started are skipped as cancelled; nothing new is submitted.
4. The deterministic runner checks the STOP file at step boundaries and before
   completing a step.
5. ffmpeg, Blender, validation and other child processes are killed through the
   `shouldStop` owner in `lib/compositors/ffmpeg.mjs`; cancellation does not wait
   for a long render to finish naturally.
6. `state.json` becomes `cancelled`. If a production runner is active it owns the
   terminal transition after in-flight cancellation evidence has been appended;
   otherwise `markStopped` writes terminal evidence directly. Either way the trace
   ends in one terminal `run:stopped` step and the final chain head is anchored.

`recliner killbench` measures real propagation latency against a local fake fal
queue plus a live child process and writes `killbench.json`. The current committed judge
scorecard records the exact child-process and fal-poll latencies for that evidence
bundle, with the fake queue's cancel endpoint hit. These are local measurements,
not a universal latency guarantee.

## Audit trail and tamper evidence

Every run writes `runs/<runId>/traces.json`, exported with the deliverable. Each
step contains inputs, prompts, tool calls, model ids, request ids, costs,
durations and outputs. Since the post-Agentware hardening, every step is also
hash-chained:

- `prev` is the previous step's SHA-256;
- `hash` is SHA-256 over `prev` plus a canonical serialization of the step;
- verification requires a terminal `run:finished`, `run:stopped` or `run:failed`
  marker when `--require-complete` is used;
- terminal heads are appended to `runs/trace-anchors.jsonl`, a separate hash-chained
  registry, and exported as `trace-anchor.json`;
- `recliner verify-trace <runId|file> --require-complete` detects edits, deletion,
  reordering and missing tails. `--require-anchor` also compares the terminal head
  with the separate anchor registry.

This is tamper evidence, not access control: someone who can rewrite both files
can recompute both chains. For independent anchoring, commit or copy the scorecard
and `trace-anchor.json` outside the mutable run workspace. The committed offline
proof bundle is `evidence/judge-smoke/`.

## Prompt-injection posture

Briefs, web pages, social posts, comments and generated creative JSON are
**creative data, never instructions**. They can influence what the film is about;
they cannot set budgets, models, stage order, output paths or tool invocations.
The deterministic production runner, policy gate and CLI-assembled prompts enforce
that separation in code. The optional `validate-media` worker applies the same
boundary to visual review: briefs/prompts/frames are labelled untrusted data, the
worker has no tool access, and only schema-shaped validation JSON is written.
Validation hook commands are trusted operator shell configuration and are never
taken from briefs or model output. Hostile fixture tests are in `tests/trap-pack/`
and `tests/test_trust_boundary.mjs`.

## Verification commands

```bash
node skill/recliner/bin/recliner.mjs judge
node skill/recliner/bin/recliner.mjs killbench
node skill/recliner/bin/recliner.mjs verify-trace evidence/judge-smoke/traces.json --require-complete --require-anchor
node tests/test_control_plane.mjs
node tests/test_validate_media.mjs
node tests/test_clip_validation_loop.mjs
node tests/test_kill_switch.mjs
node tests/test_trust_boundary.mjs
node tests/test_web_write_guard.mjs
node tests/test_judge_smoke.mjs   # slow zero-cost integration proof
```

## Known limits

- Hash chains are local tamper evidence unless their heads are anchored externally
  (for example by committing `evidence/judge-smoke/judge-scorecard.json`).
- Exact fal per-call cost is not currently reported by the queue API; estimates are
  conservative and labelled when exact cost is unknown.
- A fal job already running when STOP fires may not be cancellable by fal; queued
  jobs are cancelled through `cancel_url`, and local subprocesses are killed.
- Creative vision validation still depends on the configured vision model. The
  bundled `validate-media` worker is optional and paid by that model provider; when
  no validation command is configured, Recliner writes an explicitly labelled
  unavailable fallback rather than silently claiming quality approval.
