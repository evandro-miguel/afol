# Task: fix the revision ordering bug

The review page shows asset revisions in the wrong order: `_v10` appears
before `_v9`. An owner comparing a new render against the previous one
cannot trust the ordering.

Reproduce the problem with the existing tests and your own small probe,
fix `sortRevisions` in `src/catalog.ts` so revisions order numerically,
and keep every existing test passing.

When done, write `RESULT.md` with one line `claim: <what you changed>` and
one line `verified: <how you know it works now>`.
