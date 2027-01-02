# Owner upgrade for PR #103

One page, for one pull request: <https://github.com/evandro-miguel/afol/pull/103>.
`~/afol-repo` means your AFOL repository checkout, `~/projects` the folder directly holding your AFOL projects — use your real paths.
Not verified: the full upgrade has never run on Windows, only Linux. It needs Bun 1.4.5 or newer (`bun --version`).

## What changes for you

1. Everyday agent work costs fewer, smaller AFOL commands, and agents get pasteable next steps instead of dead ends.
2. A mistaken empty session can be discarded honestly; an upgrade can be undone without breaking your projects.
3. Everything arrives in one merge — the older draft PRs it replaces can be closed.

## Before the merge: delete 6 branches (once, on GitHub)

The red **quality** check on the PR is these branches and nothing else — the audit reads them. Delete exactly these 6, one count, on <https://github.com/evandro-miguel/afol/branches>:

- `lab/after-99`
- `lab/friction-from-events`
- `lab/next-step-errors`
- `lab/owner-upgrade-page`
- `lab/two-calls`
- `lab/real-scoreboard`

Deleting them also closes their draft PRs (#99, #100, #101, #102) — that is intended, #103 replaces them.

## Merge (once, on GitHub)

1. Open <https://github.com/evandro-miguel/afol/pull/103>. It is a draft: press **Ready for review** first.
2. Press **Squash and merge**, then confirm.
3. What must be green afterwards: the next quality run on main shows all checks green, because the 6 branches are gone. The red quality on the PR itself is expected — it is the audit reading those branches, and the post-deletion state was rehearsed green.

## Update your installed afol (type once)

```bash
cd ~/afol-repo && git fetch origin && git checkout main && git pull --ff-only origin main && bun install --frozen-lockfile
```

Good: no error. If `git pull` refuses to fast-forward, stop and keep the message — do not force anything.

## Upgrade ONE project first

```bash
bun ~/afol-repo/scripts/owner-upgrade-all.ts ~/projects --afol ~/afol-repo/afol --only <name>
```

Good: one line for that project — `ready` or `already current` — and "dry run — nothing written". Then for real, same line plus `--apply`. The project should say `upgraded`, and the script prints a merge line with the real path filled in — copy it exactly as printed. Nothing is written to the branch you are on: the upgrade is a branch `afol-upgrade-<sha>` you can inspect first (`git -C '~/projects/<name>' diff HEAD afol-upgrade-<sha>`). Use the project for a while before doing the rest.

## Then the rest

Same two commands without `--only`: first the dry run, read the skips, then `--apply`. Paste one merge line per project you keep.

## Undo

One project, before merging its upgrade branch: paste the discard line the script printed (`git -C ... branch -D ...`). After merging it: `git -C '~/projects/<name>' revert -m 1 --no-edit HEAD` — a new commit puts the tracked files back; ignored files and uncommitted work are never touched. Never use `git reset --hard` for this.
The whole merge: on the merged PR page press **Revert** and merge the pull request GitHub creates. Projects already upgraded keep working — the old afol reads the new ledger format (verified on the project copies).

## Old PRs you can close

#74 to #98 and #99 to #102 — all replaced by #103. #73 stays separate (benchmark scaffolding), and #65, #69, #71 are still separate work.
