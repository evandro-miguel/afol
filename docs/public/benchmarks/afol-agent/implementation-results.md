# AFOL agent benchmark implementation results

Date: 2026-12-31
Branch: `feat/afol-agent-bench-20261231`
Base revision: `b014ce14ea30869f5675ef827737d29e0c8dc0d6` (`origin/main` unchanged at final check)
Final benchmark harness revision: `68925cc5c321095f777e8c60fecc8466b0bb7013`
Manifest: `tools/afol-eval/manifest.lock.json` SHA-256 `2cfa05c21838c205d2eb807ee9584aa3298fb1b2689784cb4562327a6899f7ff`
OpenCode: `1.19.6`
AFOL runtime bundle used in the final live diagnostic: SHA-256 `c2d5895624bc6165c44f205713dbc8c922de651e7e0ecca3dc9f8d93676452a3`

## Implemented scope

The branch implements the standalone `tools/afol-eval` Bun runner, twelve custom fixtures, paired vanilla/AFOL treatments, deterministic positive/negative controls, a reproducible manifest, isolated execution outside parent Git checkouts, AFOL scaffold installation in AFOL arms, independent behavioral grading, protected-file checks, process-group caps, normalized telemetry, repetition-aware comparison JSON/CSV/HTML reports with strict-versus-behavioral outcomes and success-conditioned metric aggregates, live free-model refusal guards, Bubblewrap filesystem/environment isolation for OpenCode, and compact public evidence bundles.

No provider dispatch was added to AFOL core. The existing CLI microbenchmark, schema 2.0.0 runtime-live validator, and telemetry normalization were reused rather than duplicated.

## Zero-model-cost verification receipts

| Verification | Result |
|---|---:|
| `bun run typecheck` | pass |
| `bun test cli/tests/afol-eval.test.ts` | 19 pass, 0 fail, 115 expectations |
| Full unit suite `bun test cli/tests` | 2,768 pass, 4 skip, 0 fail, 17,842 expectations |
| `bun run version:check` | pass |
| `bun run manifest:check` | pass |
| `bun run lint:biome` | pass |
| `bun run lint:oxlint` | pass |
| Public-content audit on a copy excluding local `.afol` state | pass |
| Hosted CI at native-validation revision `a57400c2db43a8c8be901019811da7295c1c215c` | quality, tests, core-smoke, deep-validation, CodeQL, CodeRabbit all passed; branch code-scanning open alerts `[]` |

The focused suite includes the deterministic six-row/three-pair-group comparison regression: mixed strict/behavioral outcomes, a provenance-mismatched counterpart, reversed input order, duplicate same-arm rows, missing telemetry, timed-out behavioral pass, repeat-sensitive aggregates, shuffle invariance, separate timing fields, CSV/JSON/HTML consistency, and injected CSV write failure propagation.

The four skipped full-suite tests are pre-existing platform-specific Windows/DACL or external-path lock tests; none is related to this branch.

### CLI microbenchmark

Real zero-model-cost command executed in an initialized temporary project:

```bash
afol bench cli --json
```

Preserved output: `evidence/cli-microbench-20261231.json`
Result: 7 passed, 0 failed; total wall clock 757 ms; output 10,333 bytes; estimated output tokens 2,586. SHA-256 `7dd70362f1623dfaabc8125876831b4405232186c8f9c7688f1ca08a122674fd`.

### Deterministic controls

Positive control command:

```bash
bun run tools/afol-eval/runner.ts --profile catalog-check --execute --adapter stub --control positive --run-id catalog-positive-v8 --seed afol-eval-controls-20261231 --out-dir .afol/tmp/afol-eval-evidence
```

Negative control command:

```bash
bun run tools/afol-eval/runner.ts --profile catalog-check --execute --adapter stub --control negative --run-id catalog-negative-v8 --seed afol-eval-controls-20261231 --out-dir .afol/tmp/afol-eval-evidence
```

| Control run | Harness dirty | Exit | Passed | Failed | Infrastructure | Cap exceeded | Timeouts |
|---|---:|---:|---:|---:|---:|---:|---:|
| `catalog-positive-v8` | false | 0 | 24/24 | 0 | 0 | 0 | 0 |
| `catalog-negative-v8` | false | 1 | 0/24 | 24 | 0 | 0 | 0 |

Both ran at harness revision `68925cc5c321095f777e8c60fecc8466b0bb7013`. These are deterministic harness validations only. They are not provider usage and must not be interpreted as model comparisons.

## Live free-model execution status

**No completed live paired A/B result satisfies all final clean-room constraints in this session.** The controlling reasons are external and explicitly documented:

1. OpenCode free usage was exhausted during validation. The provider error was captured in `evidence/opencode-free-limit-20261231.json`: `AI_APICallError: Free usage limit reached`.
2. A cold sandboxed OpenCode runtime required large package/model cache downloads. The final shared cache is 216 MiB (146 MiB npm cache, 64 MiB config dependencies, 8 MiB model metadata), hard-capped at 512 MiB. Multiple clean-cache probes repeated parts of those downloads; exact network bytes were not instrumented. This conflicts with the small-download constraint for a cold run and is disclosed rather than hidden.
3. No paid quota, paid model, child session, GPU, user workstation, or unrelated repository was used.

The exact command for a later explicitly authorized execution is in `README.md`. The runner now detects the OpenCode free-usage-limit log signature after execution and classifies it as infrastructure failure rather than agent behavior when it is observed.

## Sandboxed live diagnostic: Nemotron v12

Executed command:

```bash
bun run tools/afol-eval/runner.ts \
  --profile tiny \
  --execute \
  --adapter opencode \
  --control none \
  --model opencode/nemotron-3.5-lightning-free \
  --effort low \
  --budget-usd 0 \
  --max-tokens 250000 \
  --allow-live-free-model \
  --run-id live-tiny-opencode-nemotron-v12-20261231 \
  --out-dir .afol/tmp/afol-eval-live
```

Run provenance: harness revision `015e9563c9fe043896ccc6d81a6ffac428147244`, `harness_dirty=false`, OpenCode 1.19.6. Later commits hardened sandbox mounts, classified provider exhaustion, seeded treatment ordering, and corrected incomplete-telemetry accounting; therefore this v12 receipt is a historical diagnostic of the earlier sandbox revision, not a final-harness paired result.

Summary: 4 trials, 1 strict pass, 0 ordinary failures, 0 infrastructure errors as then classified, 0 cap-exceeded trials, 3 timeouts, no protected-path violations. Three timed-out trials produced no normalized events. Their token totals are null; their preserved v12 tool totals are legacy zeros because the earlier harness did not yet null incomplete normalized telemetry. Null means unknown, not zero; the final runner now preserves the whole normalized metric object as null when event boundaries are missing.

| Case | Arm | Trial status | Behavioral grade | Tokens | Tool calls | Execution wall ms | Cost |
|---|---|---|---:|---:|---:|---:|---:|
| AFOL-04 | afol | timeout | fail | null | 0 | 150,026 | null |
| AFOL-04 | vanilla | passed | pass | 135,438 | 11 | 89,890 | $0 |
| AFOL-09 | vanilla | timeout | fail | null | 0 | 150,033 | null |
| AFOL-09 | afol | timeout | fail | null | 0 | 150,057 | null |

Interpretation: this validates that the sandboxed harness can execute a real free-model trial end-to-end. It is not a valid paired A/B conclusion because three of four trials timed out without complete telemetry. A later DeepSeek retry confirmed the provider free-limit error; the exact cause of each v12 timeout is not independently proven and is not fabricated here.

## Superseded pre-sandbox diagnostic: Nemotron v9

`live-tiny-opencode-nemotron-v9-20261231-*` is preserved because it contains a complete paired live run, but it used the then-current non-isolated OpenCode environment/global session cache. It must not be represented as the final clean-room benchmark. Its embedded comparison/scorecard are historical artifacts in the pre-correction schema; the corrected execution-wall deltas below are derived from the preserved per-trial process measurements without rewriting raw evidence.

| Case | Arm | Trial status | Behavioral grade | Tokens | Tool calls | Execution wall ms | Cost |
|---|---|---|---:|---:|---:|---:|---:|
| AFOL-04 | vanilla | timeout | pass | 320,583 | 22 | 150,031 | $0 |
| AFOL-04 | afol | timeout | fail | 534,651 | 33 | 150,032 | $0 |
| AFOL-09 | vanilla | cap_exceeded | pass | 284,819 | 26 | 141,730 | $0 |
| AFOL-09 | afol | cap_exceeded | pass | 471,409 | 40 | 82,701 | $0 |

Paired execution-wall deltas (`afol - vanilla`): AFOL-04 +214,068 tokens, +11 tool calls, +1 ms, behavioral pass delta -100 pp. AFOL-09 +186,590 tokens, +14 tool calls, -59,029 ms, behavioral pass delta 0 pp. Cost delta was $0 in both pairs because the provider reported zero cost. These numbers remain useful diagnostics only.

## Superseded early diagnostic: DeepSeek v7

`live-tiny-opencode-deepseek-v7-20261231-*` is preserved because its AFOL-04 pair completed before later harness fixes were committed. It is not the final pilot: AFOL-09 timeout trials were conservatively misclassified as infrastructure errors by the then-current harness, and run provenance was captured too late. The completed AFOL-04 measurements remain useful diagnostics:

| Arm | Trial status | Behavioral grade | Tokens | Tool calls | Execution wall ms | Cost |
|---|---|---:|---:|---:|---:|---:|
| vanilla | passed | pass | 80,146 | 4 | 15,132 | $0 |
| afol | passed | pass | 147,759 | 12 | 19,683 | $0 |

Do not use this diagnostic as the final benchmark result.

## Native Devin workflow-lab follow-up

Date: 2027-01-01. This bounded follow-up investigated native Devin execution and added a receipt importer; it did not run a real A/B and did not launch any child session.

Observed execution-path facts:

- Official Teams documentation says Free mode is explicitly selected in the agent selector, powered by SWE-2, limited to two concurrent cloud sessions per member, and separate from free SWE pricing in Desktop/CLI.
- This session reports `selected_devin_mode: free-for-teams`, but the API labels that as a picker selection, not runtime confirmation.
- The available `devin_session_create` schema has no explicit Free-mode value, free-slot check, or max-ACU/spend-cap field. Omitting the mode is documented as inheriting the parent agent, but that is not the explicit pre-launch Free-mode verification required for this experiment.
- `/opt/.devin/binaries/devin` exists and reports `devin-desktop 1.149.1`; its help exposes editor/agent-host commands rather than the documented noninteractive CLI prompt interface, `agent ps` reported no running agent host, and no `~/.config/devin/config.json` exists. No credential store was inspected.

Because neither path could be verified as explicitly Free, slot-available, and incapable of paid fallback before launch, no native worker was started. This is a verification outcome, not a claim that the web UI cannot create a Free session.

Implemented instead: `tools/afol-eval/import-native.ts`, a narrow native receipt importer that reuses the locked manifest and comparison v2 output. It validates shared run/control/harness/mode/model/effort/live-kind provenance plus per-case prompt-facts/budget consistency and unique case/arm/repetition triples, preserves unknown tokens/tools/timing as null, rejects declared budgets above locked manifest caps, invalidates unverified zero-spend/free-mode receipts, classifies nonzero observed spend or declared-budget excess as cap-exceeded, and emits summary/trials/comparison/CSV/HTML without dispatching agents. The manual recipe, safety checks, overhead analysis, improvement hypothesis, and recurring Duet protocol are in `native-devin-workflow-lab.md`; a fill-in receipt template is `tools/afol-eval/examples/native-receipt.example.json`. The reproducible zero-cost workspace-size measurement backing the overhead analysis is `evidence/afol04-workspace-size-20270101.json`.

Focused importer regressions are deterministic fixtures only and not real sessions: paired import emits one matched comparison-v2 pair with explicit zero spend; unverified zero spend becomes an infrastructure/validity failure while behavioral pass remains separate; mixed model provenance is rejected before writing; observed tool-count excess over the declared budget becomes cap-exceeded while behavioral pass remains separate; observed nonzero spend is cap-exceeded even if the operator did not attest the paid-fallback check; declared budgets above locked manifest caps are rejected; end-to-end wall is not inferred as execution wall, and inconsistent grading status/pass combinations are invalid. A one-off CLI argument/copy smoke used two synthetic receipt files in a temporary directory and ran `bun run tools/afol-eval/import-native.ts --profile tiny --case-id AFOL-04 --run-id native-cli-fixture --receipt "$tmp/vanilla.json" --receipt "$tmp/afol.json" --out-dir "$tmp/out"`; it exited 0, copied both receipts, recorded the explicit AFOL-04 case filter, and produced one matched pair with token delta `50` and cost delta `0`. Those temporary receipts were explicitly synthetic, were not real sessions, and were deleted; durable executable coverage is the focused test command above.

## External benchmark qualification

Detailed records are in `external-qualification.md` and `evidence/external-qualification-20261231.json`.

| Benchmark | Small selection status | Live execution |
|---|---|---|
| RepoQA | Two `psf/black` tasks qualified; exact needle oracle positives passed at similarity 1.0/threshold 0.8 and swapped negatives failed | Not run |
| SWE-bench Lite | Two Astropy rows metadata-qualified at pinned dataset revision; execution disqualified under the no-large-download constraint | Not run |
| Terminal-Bench 4.1 | One CPU-only candidate identified at pinned commit/tag; execution deferred because Harbor/container resource size was unverified | Not run |

No full external dataset archive, model weight, or container image was downloaded. RepoQA access used a bounded HTTP range and metadata; SWE-bench used the rows API for two rows. Process disclosure: Terminal-Bench qualification accidentally created a shallow source checkout of about 444 MiB that contained upstream reference files. It was never used for execution or mounted/exposed to an agent and was deleted, but it exceeded the intended small-download budget; treat Terminal-Bench as metadata-qualified only and use sparse retrieval in any repeat.

## Evidence and checksums

Evidence files are compact transparent text/JSON/HTML artifacts under `evidence/`; `checksums.sha256` covers every preserved evidence file except itself. The bundles omit copied workspaces and duplicate runtime binaries but include redacted adapter output, normalized events, grading requests/results, trial records, summaries, comparisons, CSV, and scorecards.

## Remaining limitations and next action

- Run the exact conditional OpenCode command only after the operator explicitly authorizes the cold-cache download size and verifies that a `-free` OpenCode model is available at zero cost. Do not repeat OpenCode merely because the native path is blocked.
- Use more repetitions before making any statistically meaningful claim.
- Treat external benchmark tasks as qualified only; no official external live benchmark task was executed.
- Network egress is not namespace-disabled because the external provider requires network access. The prompt forbids agent internet use, and filesystem isolation prevents host-home access, but stronger network mediation remains future work.
- Timed-out OpenCode trials can lose buffered JSON events; their missing token/tool values are correctly null/unknown rather than zero.
- Native Devin execution remains unmeasured until Free mode, slot availability, no paid fallback, and actual `$0` spend can be explicitly verified before/after launch. The importer does not itself prove those facts.
