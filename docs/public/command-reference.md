# Command reference

`afol help` is the live catalog. `afol help --json` includes stability
(`stable`, `experimental`, `compatibility`), aliases, and side effects.
`afol help <command>` documents one command.

Everyday aliases: `s` status, `n` new, `st` start, `d` done, `c` close,
`qt` quick-task, `v` validate, `up` update.

## Lifecycle

Human-readable `new` and `start` output includes a short next-command hint.
Start hints preserve explicit sessions and selected task ranges. Replace
`<cmd>` with an executable verification command, such as `bun test`; `-x`
executes that command and does not accept a textual test result as evidence.

Happy path (omit `--session`/`-S` when an active or bound session resolves):

```text
afol init
afol s
afol qt <theme> -t "<task>" -c "<check>"
afol n <theme> -F <F-id> -P <spec-id> -t "<task>"
afol st T-01
afol d T-01 -x "<check>"
afol c
```

`qt` is the 1-hop micro path (create → start → one verify → done → close).
`n` → `st` → `d -x` → `c` is the governed path. `d -x` / `done --test` is the
agent-facing default: argv-only verification plus observed evidence, no shell
parsing. `true`, `:`, and other shell no-ops cannot authorize done. Missing
`-x` is rejected. `done --test-shell` is local-operator-only; never use it for
agent or remote/provider execution.

`e` is diagnostic only (a separate evidence receipt without completing). Do not
teach `e` on the happy path. CI requires an explicit `-S <session-id>` or
`AFOL_SESSION`; it never relies on the active-session pointer. Multi-agent
ambiguity requires an explicit session as well.

Explicit-session examples:

```text
afol st T-01 -S <session-id>
afol d T-01 -x "<check>" -S <session-id>
afol c -S <session-id>
```

## Media handoffs and task decisions

Use `afol artifact save --kind handoff --standalone --text "<candidate, next check, owner decision>"` for a short sessionless handoff. Plain `afol s` shows verified handoff excerpts and open work items. Free handoffs are recent context until their owner has an explicit work state. Use `afol s --scope R-rig` to select a record or `afol s -S <session>` for records linked to that execution session. With several candidates, inspect the excerpts and choose the matching front. A receiving agent can run `afol s --find <subject>` to see matching record IDs, artifact paths and excerpts. A known record ID selects that owner directly. Search returns at most five matches. Partial coverage means additional records or bytes may exist. Keep the owner decision as recorded, even when another front has a newer review.

For larger projects, `afol local-state rebuild --records` builds the optional record catalog in the project state database. `afol s --find <subject> --indexed` consults that catalog and checks source and work-state digests before returning excerpts. Indexed matches are ranked by explicit open state, free context, then resolved state. Scope and rank apply before the result limit. A read never rebuilds the index. Rebuild a legacy catalog once to enable these filters. External edits can introduce unseen candidates until another rebuild. During rebuild a save may report a durable primary artifact with a pending index. Replay `afol artifact save --recover <request-id>` to reconcile it. Use `afol artifact save --pending --json` to discover interrupted publication IDs, including generated IDs. When the response includes `next_cursor`, pass it to `afol artifact save --pending --after <cursor> --json` for the next page.

Cancel an open task with `afol tr T-01 --state abandoned -r "<decision>"`. A temporary blocker uses `--state problem`. Verification counts cancelled tasks separately from completed work. Standalone record search does not inspect session evidence. Find open sessions with `afol ss -j` and task IDs with `afol ss ready -S <session> -j`. Check recorded artifact bytes with `afol s --proof -S <session> -T T-01 -j`. The result reports the historical task state alongside current proof availability. Temporary binary proof submitted under the artifact completion policy is retained in the session.

Declare that packaging depends on two independent fronts and inspect work the team can start or resume:

```text
afol ss depends -S <session> -T T-03 --depends-on T-01,T-02
afol ss ready -S <session> -j
```

Each readiness page lists up to 12 tasks per class in State Board order. Follow the displayed next command (`next_command` in JSON) until it is absent or null. The zero-based `--offset` applies to each class independently. Each call reads the current board, so restart at offset zero if tasks change during paging. Readiness describes task dependencies. Platform execution and owner acceptance require their own evidence.

Read an active plan before amending it. Use the returned hash for optimistic concurrency. A coordinator can add a pending criterion to an existing task or transfer that criterion to another existing task. Pending criteria prevent task completion. To accept a criterion, identify an observed successful receipt from the current attempt for its assigned task and record the explicit decision. After a transfer, follow the printed command (`next_command` in JSON) to inspect the original task and its transfer history. This read does not start the task or create evidence.

```text
afol ss plan show -S <session> -j
afol ss plan amend -S <session> --add-criterion "Native review" --to-task T-01 --expected-previous-hash <hash>
afol ss plan amend -S <session> --criterion "Native review" --from-task T-01 --to-task T-02 --expected-previous-hash <new-hash>
afol ss plan amend -S <session> --accept-criterion "Native review" --to-task T-02 --evidence <receipt-id> --expected-previous-hash <current-hash>
```

For tracking outside a session, adopt a handoff under its existing record ID. Omit the final ID from `work new` for a fresh record. Each change returns the next revision and retains prior decisions.

```text
afol artifact work new task "Render check" <handoff-record> -j
afol artifact work new plan "Trailer" --step "Check lighting" --step "Review mix" -j
afol artifact work rename <handoff-record> <revision> "Revised render check"
afol artifact work attach <handoff-record> <revision> <session-id>
afol artifact work link <handoff-record> <revision> parent <plan-record>
afol artifact work show <handoff-record> -j
afol artifact work resolve <handoff-record> <revision> "Operator returned the render"
```

Parent membership groups work, reference links provide context, and only `depends` links delay readiness. A tracking decision records the supplied reason. Workbench verification and external acceptance have their own evidence.

## Materialized state

Hydrate a session before inspecting or exporting its derived state:

```text
afol hydrate --session <session-id>
afol state show --session <session-id>
afol state validate --session <session-id>
afol state sync --session <session-id>
afol state export --session <session-id>
```

`state show` reads the snapshot, `state validate` checks its source hashes,
`state sync` refreshes the snapshot, and `state export` prints the hydrated
snapshot. Omit `--session` only when an active or bound session is available.

## Project and template

```text
afol bootstrap <target>
afol validate project
afol update check
afol update preview
afol update apply --dry-run
afol catchup --fix
```

## Context and project checks

For external runtime benchmarks, see [benchmark evidence](benchmark-evidence.md)
for versioned metrics and independent acceptance checks used by
`afol validate bench --pack runtime-live-agent --json`.

`afol ctx build` creates the section index. `afol ctx bundle --json --full`
returns the complete selected context. The `compact` mode is a summary only;
load balanced or larger context before executing. Missing tasks and other
context gaps remain visible in every mode. Required rule bodies are never
trimmed to meet the bundle budget: `CTX_BUDGET_INSUFFICIENT` reports the
estimated size when the remaining content cannot fit. Token budgets are
estimates, not provider-reported token usage.

AFOL includes its own integrity checks. Declare stack-specific checks through
matching project hooks in `.afol/adm/hooks/index.json`, using
`contributions.validation_commands` (for example, `python -m pytest`). Hooks
can scope checks by surface, role, and work type. AFOL does not assume Bun or
execute these commands while building context. Unmatched skills are omitted.

Rule bodies are returned on every request unless the consumer acknowledges
the exact current base:

```text
afol ctx bundle --json --consumer agent-a --context-epoch conversation-1
afol ctx bundle --json --consumer agent-a --context-epoch conversation-1 --ack-rules <base_digest>
```

Use the returned `rule_injection.base_digest` only after incorporating all
returned rules. A different consumer, new context epoch, changed rule, or
unknown digest receives full rule bodies. Change the epoch after compaction
or any loss of the acknowledged context. A null digest cannot be acknowledged.
`--persist-rule-injection` optionally records delivery diagnostics under the
existing local approval boundary; persistence is not proof of consumer memory.

## Evolution history

```text
afol evolve backfill [--offset <n>] [--limit <1-10>] [--json]
afol evolve backfill --run [--offset <n>] [--limit <1-10>] [--json]
```

Backfill previews one bounded page by default. `--run` ingests that page of
history into evolution state; repeat the command to resume oversized
telemetry pages. It reads open, closed, and archived session artifacts without
changing task state or completing sessions. Production days still require a
complete workbench session and observed passing completion evidence; failure
evidence alone never allocates one. AFOL does not execute models.

Session artifact inspection includes live and archived sessions. If the same
session ID appears in both locations, the JSON response reports it in
`conflicts` and marks coverage `partial`; selecting that session explicitly
fails until the duplicate is resolved. Whole-artifact evidence hashes the
original valid UTF-8 bytes, and malformed UTF-8 is refused.

## Standalone artifacts

Save an artifact to a standalone record, discover available records, then list
or read an owner-relative artifact without creating Evolution projections:

```text
afol artifact save --kind report --text "Review notes" --record <record-id> --json
afol evolve artifacts --records --limit <n> --json
afol evolve artifacts --records --records-cursor <token> --limit <n> --json
afol evolve artifacts --record <record-id> --json
afol evolve artifacts --record <record-id> --limit <n> --file-cursor <token> --json
afol evolve artifacts --record <record-id> --artifact <path> --json
afol evolve artifacts --record <record-id> --artifact <path> \
  --page-cursor <token> --json
afol evolve artifacts --record <record-id> --artifact <path> --byte-offset <n> --json
afol evolve artifacts --record <record-id> --search <literal> --json
afol evolve artifacts --record <record-id> --search <literal> \
  --search-cursor <token> --json
```

A save persists its request ID before publishing the artifact. Supply a stable
`--request-id` when the caller needs to recover a lost response. Two saves
without a supplied key receive distinct generated IDs. Use
`afol artifact save --recover <request-id> --json` to verify published bytes
and recover the receipt. If the writer stopped before publication, repeat the
original save with the same payload, destination and request ID.

To copy an explicitly reviewed file from temporary storage, confirm its
SHA-256 and owner, then use `artifact save --file <path> --source-digest <sha256>`
with one explicit `--session <id>` or `--record <id>` and a stable
`--request-id <id>`. The source digest is checked before writing; the artifact
and receipt retain the source path/digest, and the original is preserved.
Repeating the same request returns the same artifact. Unknown-owner files
remain review candidates; AFOL never infers their migration destination.
Archived sources can be copied to a related record; archived snapshots remain
immutable. Capture performs no secondary indexing (`index=not_requested`);
read directly by the receipt path when Evolution projections are unavailable.

Record file listings use `files_page` and `files_cursor` to continue through
the bounded owner inventory. The cursor binds the record, page size, and file
metadata snapshot; owner or source changes require a fresh listing. A directed
safe owner-relative file can be read without scanning its siblings. Such a
response sets `coverage.inventory_scanned` to `false` and reports partial
inventory coverage while retaining the selected page's own coverage.

Search has a 512 KiB per-response work budget. `read_bytes` counts complete
source bytes read, `scanned_bytes` counts complete source bytes decoded and
searched, and `work_bytes` is their sum. `search.cursor` continues at a file
boundary and binds the record, query, and file metadata snapshot. The response
also reports cumulative `total_*_bytes` across that cursor chain. A file too
large to fit one response is skipped; its omission remains explicit and keeps
the final result partial. Unsupported inventory entries also keep coverage
partial.

Reads preserve raw byte anchors and digests while redacting the presented text.
Search checks the redacted presentation. Requested page sizes clamp to at least
four bytes, offsets must be UTF-8 boundaries, and offsets at the end of
nonempty files are refused. Invalid UTF-8 sources and sources larger than the
1 MiB redaction-context budget are withheld with partial coverage. The initial
page reuses its complete redacted source snapshot for evidence promotion, and
page work budgets account for the full-context read and scan separately from
returned page bytes. Session artifact catalog work is capped at 4,096 units
across selected sessions per response, counting each owner plus its inventoried
entries. Larger catalogs are refused instead of being reported as complete.
`source_catalog` reports sessions considered, owners scanned, owner entries
scanned, and total work units. Root session-name discovery remains a separate
metadata scan. `--page-cursor` continues a content page; `--cursor` remains the
session-history cursor.

Assisted changes use an explicit version-bound review cycle. Prepare an
external-authored packet with `evolve proposal prepare --packet <path>
--dry-run`, inspect the exact stored operations with `evolve proposal show`,
then approve the displayed version before `evolve proposal apply`. Daily
suggestion acceptance only acknowledges its receipt; it does not approve a
scoped mutation. `evolve proposal evaluate <id> --version <sha256>` is
read-only; `--record` writes an evaluation receipt and requires a trusted local
interactive active task. `evolve proposal revoke` retires the exact version's
adopted context guidance. It does not undo code or skill file changes.

Proposal packets accept legacy v1 session references and owner-based v2
session or standalone-record references emitted by `evolve artifacts`.
Preparation revalidates each referenced source and refuses changed content;
record evidence does not create a synthetic session or an evaluation cohort.

## Stability

- **stable**: init, bootstrap, status, health, new/start/done/close, evidence,
  state, validate, update, safe file mutations, adapter.
- **experimental**: evolve, fleet, memory, library, bench,
  project-benchmark, telemetry, receipt, hydrate, ux.
- **compatibility**: `legacy`, `render`. Do not use these for new work.

Experimental commands may change between alpha releases.

The stable `adapter` command manages the sole optional Antigravity workspace
rule at the exact path `.agents/rules/afol.md` through `enable`, `sync`, and
`disable`. Codex reads the root `AGENTS.md` directly. AFOL preserves an
unmarked or edited rule file and reports a conflict; see [Codex and Antigravity
integration](provider-integrations.md) for activation and handoff guidance.
