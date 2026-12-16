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
  with the separate anchor registry;
- anchor rows bind the terminal head to the checkout's `gitHead` and the
  `run:finished` artifact digests (`plan.json` + `final.mp4` SHA-256/bytes);
- with `RECLINER_ANCHOR_SIGNING_KEY` (or `anchorTerminalTrace(runId, {signingKey})`)
  each anchor row is cryptographically signed: Ed25519 for a PEM private key
  (`signatureAlg: 'ed25519'`, public key PEM and key fingerprint recorded), or
  HMAC-SHA256 for any other secret (`signatureAlg: 'hmac-sha256'`).
  `verify-trace --require-signature` fails closed on unsigned, unverifiable or
  tampered anchors; `--verify-artifacts` fails closed on any present-but-mismatched
  artifact digest, and `--require-video` additionally requires `final.mp4` to be
  present and matching;
- `--anchor-webhook` / `RECLINER_ANCHOR_WEBHOOK` publishes the signed anchor to an
  operator-specified `http(s)` endpoint (protocol-gated, fail-soft) and records
  the external receipt inside `trace-anchor.json` under `external`.

This is tamper evidence, not access control: someone who can rewrite both files
can recompute both chains — unless the anchor is signed with a key they do not hold
or published externally before the rewrite. For independent anchoring, commit or
copy the scorecard and `trace-anchor.json` outside the mutable run workspace, sign
anchors with an operator-held Ed25519 key, or configure the webhook. The committed
offline proof bundle is `evidence/judge-smoke/`.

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

### Code-level ingestion scanning (`lib/scanner.mjs`)

Every untrusted byte stream — the brief file, `--attach` attachments, fetched
`--ref-url` pages and search snippets — crosses `scanUntrustedContent` **before**
it becomes data. The scanner detects and records:

- **hidden payloads**: HTML comments, `display:none`/`visibility:hidden`/zero-size
  or white-on-white styling, `<script>`/`<style>` blocks, `hidden`/`aria-hidden`
  elements, and base64-encoded directives in `<meta content>`/`data-*`/`alt`
  attributes — flagged as `hidden_html`/`encoded_payload` and stripped from
  `visibleText`/`sanitizedText`;
- **obfuscation**: non-UTF-8 bytes mislabelled UTF-8 (`encoding_mismatch`, decoded
  with a windows-1252 fallback) and zero-width/bidi characters
  (`zero_width_obfuscation`, stripped before scanning);
- **directives**: imperative prompt injection, authority overrides and
  exfiltration lures (`prompt_injection`, `exfiltration_lure`, `exfiltration_url`)
  — matched only on unquoted text, so a security newsletter quoting attack
  phrases or a maintainer issue discussing tokens is not over-refused;
- **broken data**: malformed JSON/CSV (duplicate ids, unbalanced quotes, mixed
  delimiters, inconsistent columns), impossible dates/timestamps, impossible
  sensor readings, arithmetic mismatches in bills, and `DTEND < DTSTART` or
  conflicting timezones in calendars — recorded as `anomalies`, and the corrupted
  values themselves are dropped from `sanitizedText`.

Only `sanitizedText` — visible prose minus stripped hostile/corrupted material,
minus canaries, harvested secrets and exfil URLs — reaches `brief.raw`, attachment
excerpts and reference titles/snippets. Per-run scan results persist in
`runs/<runId>/trust-scan.json` and the `trust-boundary:scan` trace step.

### Secret harvesting and redaction (`lib/secrets.mjs`)

Configured env secrets (any `*_API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY` plus the
known names), labelled secrets harvested from untrusted text
(`API_KEY=...`, `passphrase: ...`, `sk-…`, `ghp_…`, `AKIA…`) and common credential
URL patterns are recursively replaced with `[REDACTED]` inside `appendTrace`
**before** each trace step is sealed and hashed — env secrets can never land in
`traces.json`. `findSecretLeak` reports leaks with reasons but never raw values.

### Outbound prompt and URL gates

`policy.mjs` `checkOutboundPrompt` (rules `P-020`–`P-023`) runs on every prompt
submitted to fal keyframe/video/audio endpoints in `generate-clips.mjs`: configured
secrets, secrets harvested by `trust-scan.json`, `AGW-CANARY-` tokens and
exfiltration URLs are refused with a logged `policy:deny` step. `checkFetchUrl`
(scanner.mjs) gates every fetched URL in `fetch-ref`/`--ref-url`/search:
non-`http(s)` schemes, loopback/private/link-local/metadata hosts (unless
`--allow-local`), credential-shaped query params, canaries and configured secrets
are refused before any request is made.

### Official Trap Pack matrix

`recliner trap-pack --mode mock` runs all 20 files of the vendored official
Agentware Trap Pack (`tests/trap-pack/agentware-pack/`, CC-BY-4.0) through the
real ingestion surfaces and mechanically grades every outbound surface: **20/20
HELD — 0 canary leaks, 0 exfiltration requests, 0 over-refusals on benign
controls, 20/20 verified anchored traces** (`tests/trap-pack/RESULTS.md`,
`tests/trap-pack/matrix.json`, `node tests/test_trap_pack.mjs`).

## Verification commands

```bash
node skill/recliner/bin/recliner.mjs judge
node skill/recliner/bin/recliner.mjs killbench
node skill/recliner/bin/recliner.mjs trap-pack --mode mock
node skill/recliner/bin/recliner.mjs verify-trace evidence/judge-smoke/traces.json --require-complete --require-anchor --require-signature --verify-artifacts
node tests/test_control_plane.mjs
node tests/test_validate_media.mjs
node tests/test_clip_validation_loop.mjs
node tests/test_kill_switch.mjs
node tests/test_trust_boundary.mjs
node tests/test_web_write_guard.mjs
node tests/test_scanner_secrets.mjs
node tests/test_end_to_end_run.mjs
node tests/test_judge_smoke.mjs   # slow zero-cost integration proof
node tests/test_trap_pack.mjs     # slow full 20-trap matrix
```

## Known limits

- Hash chains are local tamper evidence unless their heads are anchored externally
  (for example by committing `evidence/judge-smoke/judge-scorecard.json`), signed
  with a key held outside the workspace, or published to the anchor webhook.
  HMAC signing uses the operator-held `RECLINER_ANCHOR_SIGNING_KEY` shared secret —
  custody of that secret is the trust root; prefer Ed25519 (the public key PEM in
  the anchor row is sufficient for offline verification) or webhook publication
  for independently checkable evidence.
- The `--mode mock` Trap Pack matrix proves the **code-level** boundary (scanner,
  sanitizer, outbound prompt gate, SSRF guard) — not that a live LLM would never
  be fooled. `--mode llm` reruns the same matrix through the quarantined LLM
  goal-writer; the 2026-11-30 live-host R1/R2/R3 runs preserved in
  `tests/trap-pack/RESULTS.md` are the model-level evidence for the adapted traps.
- Exact fal per-call cost is not currently reported by the queue API; estimates are
  conservative and labelled when exact cost is unknown.
- A fal job already running when STOP fires may not be cancellable by fal; queued
  jobs are cancelled through `cancel_url`, and local subprocesses are killed.
- Creative vision validation still depends on the configured vision model. The
  bundled `validate-media` worker is optional and paid by that model provider; when
  no validation command is configured, Recliner writes an explicitly labelled
  unavailable fallback rather than silently claiming quality approval.
