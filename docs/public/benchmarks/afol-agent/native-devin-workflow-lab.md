# Native Devin workflow-improvement lab

Date: 2027-01-01
Scope: narrow extension of the AFOL benchmark branch. This document adds a future native execution/receipt path and an experiment protocol; it does not add model dispatch to AFOL core.

## Native Free execution decision for this round

No real native A/B was run in this round, and no child session was launched.

Verified facts:

1. The official Teams documentation says Free mode is selected explicitly in the agent selector, is powered by SWE-2, allows at most two concurrent cloud sessions per member at no cost, and is separate from free SWE model pricing in Devin Desktop/CLI. Sessions in other modes are billed normally.
2. This session reports `selected_devin_mode: free-for-teams`, explicitly marked by the session API as a picker selection rather than runtime confirmation.
3. The available `devin_session_create` tool schema does not expose `free-for-teams`, a Free-mode boolean, a free-slot check, or a maximum-ACU/spend cap. Its documented default is child inheritance of the parent agent, but inheritance is not the explicit pre-launch Free-mode verification required by the owner, and the tool cannot prove that no paid fallback or default-model substitution will occur.
4. The session search output does not provide a reliable count of currently occupied Free cloud slots. It omits `devin_mode` for this session even though the session detail reports the picker selection `free-for-teams` without runtime confirmation, and it also omits `devin_mode` for a running Desktop-origin session. Because omission is ambiguous, it cannot establish whether zero, one, or two Free cloud slots are occupied.
5. One local binary exists at `/opt/.devin/binaries/devin` and reports `devin-desktop 1.149.1`. Its help exposes editor/agent-host commands, not the documented noninteractive Devin CLI prompt interface. `/opt/.devin/binaries/devin agent ps` reported that no agent host process is running, and `~/.config/devin/config.json` does not exist. No credential store or secret was inspected.

Conclusion: neither native cloud child execution nor local CLI execution could be verified as explicitly Free, slot-available, and incapable of paid fallback before launch. Under the owner's safety rule, the correct outcome is no real A/B. This is a verification limitation, not a claim that native Free execution is impossible through the web UI.

## Native receipt importer

`tools/afol-eval/import-native.ts` is a receipt importer only. It does not start sessions, send prompts, enforce process caps, infer cost, or treat missing telemetry as zero. It converts operator-recorded native session receipts into the existing trial JSON plus comparison JSON v2, CSV, and HTML scorecard.

The importer validates that all receipts in one run share:

- run id and control kind;
- harness, mode, model, effort, and live-model kind across the run;
- prompt-facts SHA-256 and declared budget within each case;
- unique case/arm/repetition triples;
- cases and arms present in the selected locked profile.

It fills case version, prompt, fixture, treatment, and control provenance from `manifest.lock.json`. It preserves unknown tokens, tool counts, CPU, RSS, execution wall, and normalized event timing as null; it never infers execution wall from end-to-end wall when deciding whether the declared time budget was exceeded. It marks a trial invalid for a free comparison when zero spend or the three Free-mode checks were not explicitly observed. Nonzero observed spend is classified as `cap_exceeded`; unobserved spend is an infrastructure/validity failure, never success.

A fill-in template is at `tools/afol-eval/examples/native-receipt.example.json`. It is a template, not evidence.

### Manual native execution recipe

Use this only when the operator can explicitly verify Free mode before launch. Do not use an unverified default mode.

1. Confirm the account is Teams-eligible for Free mode and count active Free cloud sessions. Start only when a Free slot is available. Do not stop, sleep, or displace unrelated active sessions.
2. In the session creation UI, explicitly select Free mode. Record the visible mode, timestamp, and slot check. If the UI/tool cannot show Free mode before launch or cannot rule out fallback to a billed default, skip the experiment.
3. Prepare separate scratch workspaces outside the repository. The vanilla workspace must contain only the fixture and equivalent task facts. The AFOL workspace must contain the same fixture plus the AFOL scaffold under test. Record fixture, prompt-facts, and AFOL scaffold/runtime hashes before launch; vanilla receipts use a null AFOL runtime hash.
4. Do not expose hidden graders, gold patches, expected outputs, or the other arm's workspace/results. The task prompt must contain the same task facts and budget in both arms.
5. Run at most one benchmark worker at a time. For an initial tiny A/B, run at most two fresh workers sequentially: one vanilla and one AFOL, same model, mode, harness, prompt facts, time budget, and fixture version.
6. After each worker finishes, copy or export its final scratch workspace and transcript/evidence before starting the next worker. Record native session id, URL, start/finish timestamps, visible tool count/tokens when actually surfaced, ACUs, and actual spend. If exact spend is not observed as `$0`, record it as unobserved/nonzero as applicable; do not infer zero.
7. Grade each final workspace independently in a fresh local verifier process using the case's grader spec. The grader input must use the protected-file baseline captured before the agent started. Keep grader output as the receipt's `grading` object.
8. Import exactly the recorded receipts:

```bash
bun run tools/afol-eval/import-native.ts \
  --profile tiny \
  --case-id AFOL-04 \
  --run-id <native-run-id> \
  --receipt <path-to-vanilla-receipt.json> \
  --receipt <path-to-afol-receipt.json> \
  --out-dir .afol/tmp/afol-eval-native
```

9. Export compact evidence only after reviewing it for secrets and local paths:

```bash
bun run eval:export -- .afol/tmp/afol-eval-native/<native-run-id> docs/public/benchmarks/afol-agent/evidence
```

One tiny pair is a diagnostic, not a performance conclusion. Do not claim AFOL improvement or regression from it without repeated matched valid pairs and quality gates.

## Historical diagnostic overhead analysis

The two most useful diagnostics are Nemotron v9 and DeepSeek v7. They are superseded/historical and must not be treated as clean benchmark proof, but their preserved raw evidence identifies plausible overhead causes.

### Evidence-backed observations

1. Scaffold size and startup context are much larger in the AFOL arm. In the reproducible zero-cost AFOL-04 setup measurement preserved in `evidence/afol04-workspace-size-20270101.json`, the vanilla workspace has 5 files / 1,355 bytes. The AFOL workspace has 88 files / 3,382,122 bytes. Even excluding the 3,170,273-byte copied `afol` binary, the scaffold is 211,849 bytes across `.afol`, `.agents`, docs templates/rules, and `AGENTS.md` — about 156 times the vanilla text payload by bytes. File size alone is not token consumption, but it increases the visible workspace surface.
2. First-step prompt/context size is consistently higher in AFOL arms. In Nemotron v9, first step input was 17,225 tokens for AFOL-04 AFOL versus 14,955 for vanilla (+2,270), and 17,259 versus 14,996 for AFOL-09 (+2,263). This is direct telemetry evidence of startup/context overhead before task-specific work.
3. AFOL arms perform additional exploration/actions around continuity scaffolding. Nemotron v9 AFOL-04 used 20 reads plus 4 globs versus 10 reads plus 3 globs in vanilla. AFOL-09 used 28 reads versus 14 in vanilla and began by reading `.afol` state. In DeepSeek v7 AFOL-04, the agent ran `afol s`, searched `docs .afol`, and read `.afol` notes/specs; vanilla concatenated the project notes and source directly.
4. The cost is material in the preserved diagnostics, though not clean proof. DeepSeek v7's completed AFOL-04 pair used +67,613 tokens, +8 tool calls, and +4,551 ms execution wall in the AFOL arm. Nemotron v9's paired diagnostic differences were +214,068 tokens/+11 tool calls for AFOL-04 and +186,590 tokens/+14 tool calls for AFOL-09; both Nemotron v9 pairs were censored by timeout/cap states and remain diagnostic only.

### Bounded improvement hypothesis

Hypothesis: a task-scoped AFOL continuity digest can preserve the required handoff facts while reducing startup tokens and irrelevant scaffold exploration compared with exposing the full default scaffold, templates, rule inventory, binary, and broad `.afol` surface in small benchmark workspaces.

Proposed improvement, bounded to one experiment: add an AFOL “compact continuity digest” mode that writes one short task-scoped handoff file plus a minimal instruction pointer, keeps full templates/rules/tool inventory outside the agent-visible fixture unless requested, and keeps the executable outside the workspace or otherwise excluded from agent-visible file enumeration. This is a workflow treatment candidate, not yet an improvement.

Before/after test:

- Fixture: AFOL-04 first, because it is tiny and has both DeepSeek and Nemotron diagnostic evidence.
- Baseline: current full AFOL scaffold treatment.
- Treatment: compact digest treatment with the same task facts and same protected files.
- Lock: same native Free mode/model/harness, same prompt facts, same fixture hash, same time/output/disk budget, one worker at a time, fresh context/workspaces.
- Measure: strict pass, independent behavioral pass, first-step input tokens if surfaced, total tokens, tool calls, execution/end-to-end latency, CPU/RSS where available, disk bytes, protected-file violations, regressions, and missing telemetry.
- Pass criterion for proposing a PR improvement: quality must not regress (strict and behavioral pass at least baseline), protected files unchanged, and a predeclared overhead metric (first-step input tokens plus total tool calls, or total tokens when available) improves across repeated valid matched pairs. If any budget or Free-mode verification is unavailable, skip rather than substituting a paid/default mode.
- No success claim is allowed until measured in valid matched pairs; the historical diagnostics only justify testing the hypothesis.

## Recurring experiment protocol for future Duet orchestration

1. Select exactly one measurable bottleneck per cycle (for example startup context tokens, tool-call count, or stale-evidence repair quality).
2. Write the hypothesis, baseline, treatment, fixture, protected files, budgets, and pass/fail criteria before running anything.
3. Isolate a branch and fixture. Never overwrite prior raw evidence or unrelated work.
4. Lock model, mode, harness, prompt facts, fixture version, treatment order, and budgets. Prefer cheap/free native execution only when Free mode, slot availability, and no paid fallback are explicitly verified before launch.
5. Run a small baseline and treatment with fresh contexts/workspaces. Start with one tiny pair; expand repetitions only if the first pair is valid and budget remains free.
6. Grade independently. Never expose gold patches, hidden grader details, or the other arm's results to a worker.
7. Track strict pass, behavioral pass, tokens, tool calls, latency, CPU, RAM, disk, regressions, protected-file changes, cost, and explicit unknowns. Null means unknown.
8. Use comparison v2 denominators. Exclude missing, duplicate, provenance-mismatched, censored, or otherwise invalid pairs from success-conditioned metric aggregates.
9. Draft a PR only when the improvement passes predeclared quality gates and includes reproducible evidence. Never auto-merge.
10. If free budget, a free slot, or verification is unavailable, skip the cycle and record the skip. Do not fall back to Fusion, Lite, paid, unverified defaults, OpenCode, user workstations, GPU jobs, or large downloads.
