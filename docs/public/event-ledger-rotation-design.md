# Event ledger rotation design

Status: design only, tracked in [issue #83](https://github.com/evandro-miguel/afol/issues/83). No rotation command exists.

## Problem

`.afol/data/events/events.jsonl` is append-only, cannot be rebuilt from other files, and is bounded at 16 MiB or 100,000 lines. Rotation must preserve old records while letting normal lifecycle commands avoid repeatedly paying for all history.

## Readers affected

A logical reader is needed everywhere the single file is read today:

- validated and raw append preflight, including duplicate-id checks;
- strict project validation and session-health diagnosis;
- workbench-index rebuild and freshness checks;
- close-time diagnostic recovery;
- archive/restore state reconstruction;
- telemetry query, report, and export;
- tests and diagnostics that read the ledger directly.

If every reader still concatenates every segment, rotation moves bytes but does not solve the latency problem. Rotation must therefore happen at a clean lifecycle boundary: all sessions in the active segment are closed. Normal lifecycle and close recovery then read only the active segment. Historical telemetry/archive operations read older segments explicitly. Strict validation may use a verified segment manifest so an unchanged sealed segment does not need to be reparsed every time.

## Recommended option: immutable numbered segments

Use a directory such as `.afol/data/events/segments/` with immutable files `000001.jsonl`, `000002.jsonl`, and an active `events.jsonl` at the current path. A small `rotation.json` records the active sequence, sealed segment sizes, line counts, hashes, first/last ids, and validation state. Rotation copies no event content into a new compaction format: it atomically renames the current active file to the next sealed segment, updates the manifest, fsyncs both file and directories, then creates a fresh active ledger. A crash before manifest commit leaves the old active file authoritative; a crash after it leaves the sealed file discoverable and recoverable. There is never a rewrite or deletion of historical records.

Rotation is manual and owner-approved at first. Precondition: strict validation passes, all sessions are closed, and no other AFOL process holds workbench locks. The operation must refuse if any session is open, any segment is invalid, a duplicate id would result, or the project uses a remote/shared worktree state that cannot be quiesced.

## Git merge behavior

Sealed segments are immutable, so independent clones normally merge them as additive files. The active file remains append-only JSONL and can still conflict when two agents commit divergent tails; rotation does not solve concurrent git writes. Keeping the active file small reduces conflict size and review noise. `rotation.json` can conflict if rotations happen on two branches; because it is small and structurally validated, the correct resolution is to preserve every distinct sealed segment and choose the highest continuous sequence, never to discard a segment. Deterministic sequence numbers can collide across branches, so manifest validation must treat duplicate segment names with different hashes as a hard error requiring owner resolution.

## Old CLI reaction

An old CLI knows only `events.jsonl`. After rotation it would treat the fresh active file as the whole ledger and silently lose closed-session history, telemetry history, archive markers, duplicate-id memory, and some close diagnostics. That is unsafe even if many surface checks still pass. A schema marker cannot reliably stop old CLIs because unknown event types are warnings. Therefore rotation must not be activated in a project while old CLIs may write to it. The owner must first ensure all agents use a CLI that understands segments. Future versions may add a hard compatibility gate, but that gate is outside this design round.

## Strict validation requirements

Strict validation must validate the active segment and every sealed segment, check final newlines and schema, reject duplicate ids across segments, verify sequence continuity, sizes, line counts, and hashes in `rotation.json`, and confirm that no sealed segment is mutable drift. It must apply memory/candidate bounds across the logical ledger rather than reading unbounded concatenated text. A valid manifest may cache per-segment validation, but content drift or hash mismatch invalidates that segment immediately.

## Rejected alternatives

- **Rewrite/compaction in place:** smallest disk use, but destroys the append-only evidence property and cannot represent authorizing history faithfully.
- **Unbounded monthly files:** simple, but every logical reader still scans all history and old CLIs silently under-read.
- **External database:** faster queries, but a large migration, new durability/indexing failure modes, and poor fit for a git-visible project artifact.

Recommendation: implement immutable numbered segments behind an explicit owner-approved rotation command only after lifecycle atomicity is fixed and a logical segmented reader exists. Until then, the near-limit warning is truthful: tell the owner and use this issue for the rotation decision.
