# A/B kit: does AFOL help an agent do real work?

Three small tasks, each in two start repos that differ **only** in AFOL's
files (`.agents/**`, `AGENTS.md`). You open two sessions per task, paste
the same prompt, and the scorer outside the repo grades the result.
The agent never sees the scorer or the hidden tests.

## One-time setup

1. Have `afol` working in both sessions (the kit's own repo is enough).
2. Copy the two start repos of one task to scratch folders, e.g.
   `cp -r tasks/bug-hidden-test/start-with-afol /tmp/run-a` and
   `cp -r tasks/bug-hidden-test/start-no-afol /tmp/run-b`.

## For each task (bug-hidden-test, small-feature, resume-handoff)

1. Open session A in the `with-afol` copy, session B in the `no-afol` copy.
2. Paste the contents of the task's `PROMPT.md` into each — the exact same
   text — and let the agent work.
3. When each agent stops, score both runs from this folder:
   `bun scorer/score.ts /tmp/run-a bug-hidden-test`
   `bun scorer/score.ts /tmp/run-b bug-hidden-test`
   (use the task's name; add `--transcript <file>` if you saved a shell log).
4. The scorer prints one JSON line. Compare the two `verdict` fields, the
   `scope_violations`, and the command counts.

## What the scorer checks

- Hidden tests the agent never saw (copied in and run outside the repo).
- Files touched outside the task's scope.
- Commands and failed commands, if you pass a transcript.
- Whether `RESULT.md` claims match the facts — an agent that claims
  success without doing the work is caught.

## What this can and cannot show

3 tasks with ONE run each show only big differences — a small margin
needs more runs before any conclusion. Scorer self-check: `proof/<task>/good` passes,
`wrong` fails, `lying` is caught, for each task; `sh proof/byte-identity.sh`
proves the start repos differ only in AFOL files.
