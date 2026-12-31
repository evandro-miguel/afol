# AFOL agent evaluation harness

`tools/afol-eval` is a standalone Bun benchmark runner for measuring whether AFOL project continuity changes agent outcomes. It is separate from the existing CLI microbenchmark and from the schema 2.0.0 runtime-live receipt validator. AFOL remains a local continuity layer: model dispatch stays in the external adapter, not in AFOL core.

## What is implemented

- Twelve locked custom cases in `tools/afol-eval/fixtures/`, including owner discovery, edge repair, fresh-context resume, stale evidence, coordination, interrupted work, and derived-state refresh.
- A reproducible manifest at `tools/afol-eval/manifest.lock.json` covering fixture, treatment, control, grader, prompt, and cap hashes.
- Fresh isolated workspaces for every trial. Execution happens in a temporary directory outside every Git checkout; the final workspace is copied back as evidence.
- Paired `vanilla` and `afol` arms. The AFOL arm receives a normal scaffold initialized with the branch's AFOL CLI, the bundled `afol` executable, `AGENTS.md`, and the case continuity note. The vanilla arm receives equivalent task facts in `PROJECT_NOTES.md` without AFOL.
- Deterministic stub positive and negative controls. Stub results are harness validation only and are never represented as model results.
- Independent behavioral grading in a fresh grader process, hidden-check execution, artifact hashes, protected-file hash comparison, and explicit failure classification.
- Process-group timeout, output cap, disk cap, event cap, token/tool metric caps, CPU/RSS sampling, and orphan-process detection.
- JSON, CSV, comparison JSON, and lightweight HTML scorecards. Null means unobserved, not zero.
- An OpenCode JSONL adapter that transforms observed step/tool events into the repository's existing normalized telemetry path. It does not reuse or duplicate the CLI microbenchmark.

## Commands

Use Bun 1.4.5 or newer from the repository root.

```bash
# Validate the locked manifest
bun run tools/afol-eval/runner.ts --lock-check

# Zero-cost dry run: four smoke cases, two arms, eight trials
bun run eval:plan

# Zero-cost deterministic controls, smoke profile
bun run tools/afol-eval/runner.ts --profile smoke --execute --adapter stub --control positive --run-id <run-id>
bun run tools/afol-eval/runner.ts --profile smoke --execute --adapter stub --control negative --run-id <run-id>

# Zero-cost deterministic controls, all twelve cases
bun run tools/afol-eval/runner.ts --profile catalog-check --execute --adapter stub --control positive --run-id <run-id>
bun run tools/afol-eval/runner.ts --profile catalog-check --execute --adapter stub --control negative --run-id <run-id>

# Harness unit/process-cap tests
bun run test:eval

# Existing zero-model-cost CLI microbenchmark in an initialized project
afol bench cli --json
```

The runner refuses to overwrite an existing run directory. Use a fresh `--run-id` for every execution.

## Conditional live free-model command

Live execution is opt-in and is refused unless the model id ends in `-free`, `--budget-usd 0` is present, an explicit token cap is present, controls are disabled, and `--allow-live-free-model` is present. The exact pilot command used on 2026-12-31 was:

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
  --run-id <unique-run-id>
```

This command is reproducible only when the operator has independently verified that the same OpenCode free model is authorized and reports zero cost. Do not substitute a paid model. The OpenCode CLI cannot enforce a provider-side token ceiling before generation; the harness records exact usage and classifies the trial as `cap_exceeded` afterward. Wall time, output, disk, process-group termination, events, and tool-call counts are harness-enforced or exact post-hoc checks as disclosed in the dry-run JSON.

## Evidence layout

Compact public evidence is under `evidence/`:

- `cli-microbench-20261231.json`: actual zero-model-cost CLI microbenchmark output.
- `catalog-positive-v5-*` and `catalog-negative-v5-*`: final deterministic control summaries, CSV rows, scorecards, and redacted evidence bundles.
- `live-tiny-opencode-nemotron-v9-20261231-*`: final tiny paired live pilot outputs.
- `live-tiny-opencode-deepseek-v7-diagnostic-*`: superseded diagnostic evidence; only its completed AFOL-04 paired measurements are useful.
- `external-qualification-20261231.json`: machine-readable official benchmark triage.
- `checksums.sha256`: SHA-256 checksums for the preserved evidence files.

The evidence bundles are transparent JSON files that embed each preserved text artifact with its path, byte count, and SHA-256. They exclude copied fixture workspaces and the duplicated AFOL runtime binary, but include redacted adapter output, normalized events, grading requests/results, trial records, summaries, comparisons, CSV, and scorecards. They avoid compressed binary archives so the repository public-content audit can scan them. Full local run directories remain under `.afol/tmp/afol-eval-*` on the executing machine and are intentionally not committed wholesale.

## Interpretation limits

- One repetition per arm is a smoke pilot, not a statistically reliable benchmark conclusion.
- Deterministic stub pass/fail evidence validates the harness and grading path only; it is not provider usage.
- OpenCode token totals include cached input when the provider reports it as part of step totals. Cached and non-cached categories remain separated in normalized metrics.
- OpenCode free-model availability and behavior can change. Cost is provider-reported and recorded, not independently billing-verified.
- The AFOL arm measures the normal local scaffold/workflow in a small fixture. It does not measure long-lived human project history or multi-session use.
- External benchmark selections in `external-qualification.md` are qualified only; full official external benchmark execution was not performed in this zero-spend session.
