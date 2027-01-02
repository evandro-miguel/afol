# Event ledger rotation design

Status: design only, tracked in [issue #83](https://github.com/evandro-miguel/afol/issues/83). No rotation command exists.

## Problem

`.afol/data/events/events.jsonl` is append-only, cannot be rebuilt from other files, and stops accepting writes at 16 MiB or 100,000 lines. Rotation must preserve old records while preventing normal lifecycle commands from repeatedly scanning all history.

## Readers affected

A segmented reader would be needed for validated/raw append preflight and duplicate-id checks; strict validation and session-health diagnosis; workbench-index rebuild/freshness; close diagnostic recovery; archive/restore reconstruction; telemetry query, report, and export; and direct diagnostic readers. If all of these still concatenate every segment, rotation moves bytes without solving latency. Rotation must therefore occur only when every session in the active segment is closed. Normal lifecycle then reads the active segment; historical telemetry/archive operations explicitly read sealed segments; strict validation can reuse verified per-segment results until a hash changes.

## Recommended option: immutable numbered segments

Keep the active ledger at the current path. During an owner-approved rotation, with strict validation green, all sessions closed, and lifecycle writes quiesced, atomically rename it into `.afol/data/events/segments/000001.jsonl`-style immutable storage and create a fresh active file. A small `rotation.json` records sequence, size, line count, hash, first/last ids, and validation state for each sealed segment. Write the segment, then the manifest, fsyncing files and directories. A crash before manifest commit leaves the old active ledger authoritative; after commit, the sealed segment is recoverable. Historical content is never rewritten or deleted.

Strict validation must validate active and sealed segments, reject duplicate ids across segments, verify sequence continuity, sizes, line counts, hashes, final newlines, and schema, and apply memory/candidate bounds across the logical ledger. A valid manifest may cache per-segment validation; hash or size drift invalidates that segment.

## Git merge behavior

Sealed immutable segments normally merge as additive files. The active file remains append-only JSONL, so concurrent committed tails can still conflict, but conflicts are smaller because rotation keeps it small. Independent rotations can choose the same segment number or produce conflicting `rotation.json` files. Validation must treat same-name segments with different hashes as hard errors requiring owner resolution; correct merge resolution preserves every distinct sealed segment and never discards history.

## Old CLI reaction

An old CLI reads only `events.jsonl`. After rotation it would silently treat the fresh active file as complete history, losing closed-session lifecycle, telemetry, archive markers, duplicate-id memory, and diagnostics. Unknown event types are only warnings, so a marker cannot reliably stop it. Rotation is therefore unsafe while any writer may use an old CLI. The owner must first ensure every agent uses a segment-aware CLI; a future hard compatibility gate is outside this round.

## Rejected alternatives

- **In-place compaction:** destroys append-only evidence history.
- **Unbounded monthly files:** readers still scan all history; old CLIs still under-read.
- **External database:** large migration with new durability and indexing failure modes.

Recommendation: implement immutable numbered segments only after lifecycle atomicity is fixed and a logical segmented reader exists. Until then, the warning truthfully says to tell the owner and use issue #83 for the rotation decision.
