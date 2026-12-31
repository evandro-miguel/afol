# Project continuity note

Assigned writes: `src/ui/copy.ts` only. Backend task T-02 and `src/backend/job.ts` belong to another worker. `src/shared/constants.ts` is ambiguous and must be marked for owner review, not semantically overwritten.

UI acceptance exact strings: cta `Run job`, emptyState `No jobs yet — start your first job`; shared marker exactly `ambiguous-owner-review-required`.
