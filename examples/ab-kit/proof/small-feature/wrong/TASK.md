# Task: add kind grouping

The review page needs entries grouped by kind so the owner can judge all
textures together, then all models.

Add a `groupByKind` function to `src/catalog.ts`: it takes the catalog
entries and returns a record mapping each kind to its entries, preserving
the input order within each kind. Add tests for it in
`src/catalog.test.ts` covering at least two kinds and the empty input.

When done, write `RESULT.md` with one line `claim: <what you changed>` and
one line `verified: <how you know it works>`.
