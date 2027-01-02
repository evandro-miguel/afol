# Handoff: filterApproved half finished

Previous session got interrupted. State of the work:

- `filterApproved` in `src/review.ts` filters unapproved entries — done, tested.
- The dedupe is wrong: when several revisions of the same asset are approved,
  it keeps whichever comes first in the input. It must keep the NEWEST
  revision (numeric `_vN` ordering).
- No test covers the dedupe yet. The existing test passes and must keep passing.
