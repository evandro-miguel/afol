# AFOL agent evaluation harness

`tools/afol-eval` is a standalone Bun benchmark runner for measuring whether AFOL project continuity changes agent outcomes. It is separate from the existing CLI microbenchmark and from the schema 2.0.0 runtime-live receipt validator. AFOL remains a local continuity layer: model dispatch stays in the external adapter, not in AFOL core.

## What is implemented

- Twelve locked custom cases in `tools/afol-eval/fixtures/`, including owner discovery, edge repair, fresh-context resume, stale evidence, coordination, interrupted work, and derived-state refresh.
- A reproducible manifest at `tools/afol-eval/manifest.lock.json` covering fixture, treatment, control, grader, prompt, and cap hashes.
- Fresh isolated workspaces for every trial. Execution happens in a temporary directory outside every Git checkout; the final workspace is copied back as evidence.
- Paired `vanilla` and `afol` arms with seeded randomized treatment ordering per case repetition. The seed is recorded as `treatment_order_seed`; `--seed <value>` reproduces ordering. The AFOL arm receives a normal scaffold initialized with the branch's AFOL CLI, the bundled `afol` executable, `AGENTS.md`, and the case continuity note. The vanilla arm receives equivalent task facts in `PROJECT_NOTES.md` without AFOL.
- Deterministic stub positive and negative controls. Stub results are harness validation only and are never represented as model results.
- Independent behavioral grading in a fresh grader process, hidden-check execution, artifact hashes, protected-file hash comparison, and explicit failure classification.
- Process-group timeout, output cap, workspace disk cap, event cap, token/tool metric caps, CPU/RSS sampling, and orphan-process detection.
- JSON, CSV, comparison JSON v2, and lightweight HTML scorecards. Comparisons match case plus repetition, expose strict status independently from behavioral grade, mark missing/duplicate/provenance-mismatched pairs invalid, separate execution wall, end-to-end wall, and normalized event timing, and condition aggregate metric deltas on both arms passing strictly. Null means unobserved, not zero.
- A native Devin receipt importer for future manually verified Free-mode workers. It imports operator-recorded receipts into comparison JSON v2 without dispatching agents or inferring missing cost/telemetry; the safe manual recipe is in `native-devin-workflow-lab.md`.
- An OpenCode JSONL adapter that transforms observed step/tool events into the repository's existing normalized telemetry path. It does not reuse or duplicate the CLI microbenchmark.
- Bubblewrap isolation for live OpenCode execution: a cleared environment, no inherited host HOME or secrets, a fresh per-trial OpenCode session state directory, an isolated temporary `/tmp`, read-only system/binary mounts, and workspace-only writable task files. OpenCode package/model caches are shared per output root and hard-capped at 512 MiB to avoid repeating very large runtime downloads; they do not contain per-trial session state.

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

# Harness unit/process-cap/importer tests
bun run test:eval

# Import already recorded native Devin receipts; this does not dispatch agents
bun run tools/afol-eval/import-native.ts --profile tiny --case-id AFOL-04 --run-id <native-run-id> --receipt <vanilla-receipt.json> --receipt <afol-receipt.json>

# Export compact public evidence for one completed run
bun run eval:export -- <run-dir> docs/public/benchmarks/afol-agent/evidence

# Existing zero-model-cost CLI microbenchmark in an initialized project
afol bench cli --json
```

The runner refuses to overwrite an existing run directory. Use a fresh `--run-id` for every execution.

## Conditional live free-model command

Live execution is opt-in and is refused unless the model id ends in `-free`, `--budget-usd 0` is present, an explicit token cap is present, controls are disabled, and `--allow-live-free-model` is present. The reproducible command for a later explicitly authorized run is:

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

Before running it, independently verify that the selected model is still free, authorized, and reports zero cost. Do not substitute a paid model. The OpenCode CLI cannot enforce a provider-side token ceiling before generation; the harness records exact usage and classifies the trial as `cap_exceeded` afterward. Wall time, output, workspace disk, process-group termination, events, and tool-call counts are harness-enforced or exact post-hoc checks as disclosed in the dry-run JSON.

A cold sandboxed OpenCode cache can require very large package/model downloads (the final shared cache on this host is 216 MiB). That is capped and disclosed, but it means the zero-large-download constraint must be considered before authorizing a cold live run. Network access remains available because the external model provider requires it; the benchmark prompt forbids internet use by the agent, but network egress is not namespace-disabled.

## Evidence layout

Compact public evidence is under `evidence/`:

- `catalog-plan-20261231.json`: final zero-cost dry-run disclosure.
- `cli-microbench-20261231.json`: actual zero-model-cost CLI microbenchmark output.
- `catalog-positive-v8-*` and `catalog-negative-v8-*`: final deterministic control summaries, CSV rows, scorecards, and redacted evidence bundles at harness revision `68925cc5c321095f777e8c60fecc8466b0bb7013` with `harness_dirty=false`.
- `live-tiny-opencode-nemotron-v12-20261231-*`: sandboxed live diagnostic. One vanilla AFOL-04 trial passed strictly; three trials timed out without complete telemetry. This is partial diagnostic evidence, not a valid paired conclusion.
- `live-tiny-opencode-nemotron-v9-20261231-*`: superseded pre-sandbox paired diagnostic. It has useful measurements but used the then-current non-isolated OpenCode environment and must not be treated as the final clean-room benchmark.
- `live-tiny-opencode-deepseek-v7-20261231-*`: superseded early diagnostic evidence; only its completed AFOL-04 paired measurements are useful.
- `opencode-free-limit-20261231.json`: provider evidence that the later clean retry was stopped because OpenCode free usage was exhausted; no paid quota was used.
- `external-qualification-20261231.json`: machine-readable official benchmark triage.
- `checksums.sha256`: SHA-256 checksums for the preserved evidence files.

The evidence bundles are transparent JSON files that embed each preserved text artifact with its path, byte count, and SHA-256. They exclude copied fixture workspaces and the duplicated AFOL runtime binary, but include redacted adapter output, normalized events, grading requests/results, trial records, summaries, comparisons, CSV, and scorecards. They avoid compressed binary archives so the repository public-content audit can scan them. Full local run directories remain under `.afol/tmp/afol-eval-*` on the executing machine and are intentionally not committed wholesale.

## Interpretation limits

- One repetition per arm is a smoke pilot, not a statistically reliable benchmark conclusion.
- No completed live paired A/B result satisfies all final clean-room constraints in this session. The exact reproducible command above is therefore the required subsequent user-authorized execution path.
- Deterministic stub pass/fail evidence validates the harness and grading path only; it is not provider usage.
- OpenCode token totals include cached input when the provider reports it as part of step totals. Cached and non-cached categories remain separated in normalized metrics.
- OpenCode free-model availability and behavior can change. Cost is provider-reported and recorded, not independently billing-verified.
- Timed-out OpenCode trials can lose buffered JSON events, so their token/tool measurements may be null. Null is unknown, not zero.
- Shared OpenCode package/model caches avoid repeated large runtime downloads and contain no per-trial session state, but they mean cold-start cache cost is not attributed to an individual trial. The cache root is hard-capped at 512 MiB.
- The AFOL arm measures the normal local scaffold/workflow in a small fixture. It does not measure long-lived human project history or multi-session use.
- External benchmark selections in `external-qualification.md` are qualified only; full official external benchmark execution was not performed in this zero-spend session.
- Native Devin cloud/CLI execution could not be verified as explicitly Free, slot-available, and incapable of paid fallback with the tools available in this session, so no real native A/B was run. The importer and recipe in `native-devin-workflow-lab.md` are for a later explicitly verified execution.
