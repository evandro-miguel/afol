# Owner upgrade: one command for every project

One page. Every typed line was tested by copying it exactly on Linux. Windows and WSL are **not tested** — the lines are POSIX shell, so run them inside WSL, not in PowerShell or CMD.
`~/afol-repo` means your AFOL repository checkout — use your real path.
`~/projects` means the folder directly holding your AFOL projects — use your real path.

## 1. Merge the release candidate (once, on GitHub)

Open <https://github.com/evandro-miguel/afol/pull/99> and press **Merge** (it is a draft: mark ready first).
Good: the pull request shows "Merged". If GitHub reports conflicts, stop — the merge was tested clean, so something else changed; keep the message.

## 2. Update your installed afol (once, line 1 of 3)

```bash
cd ~/afol-repo && git fetch origin && git checkout main && git pull --ff-only origin main && bun install --frozen-lockfile && ./afol --version
```

Good: prints `afol 0.1.0-alpha.1`, exit 0. If `git pull` says it cannot fast-forward, your checkout has local commits — run `git status`, keep the output, stop; do not force anything.

Until the script lands on main, fetch just this one file (part of the same line 1):

```bash
cd ~/afol-repo && git checkout origin/lab/owner-upgrade-page -- scripts/owner-upgrade-all.ts 2>/dev/null; ls scripts/owner-upgrade-all.ts
```

Good: the file exists. Skip this once `lab/owner-upgrade-page` is merged.

## 3. Look before you leap (line 2 of 3)

```bash
bun ~/afol-repo/scripts/owner-upgrade-all.ts ~/projects --afol ~/afol-repo/afol
```

Good: one line per project — `ready`, `already current`, or `skip, because ...` — and "dry run — nothing written".
Read the skips first: a project with uncommitted files, or a merge under way, needs you to finish that work before rerunning. Nothing was written yet.

## 4. Upgrade everything (line 3 of 3)

```bash
bun ~/afol-repo/scripts/owner-upgrade-all.ts ~/projects --afol ~/afol-repo/afol --apply
```

Good: a table where every project says `upgraded` or `already current`, plus merge/discard lines.
What it does per project: nothing is ever written to the branch you are on. Each upgrade happens in a temporary git worktree on a branch `afol-upgrade-<sha>`; the worktree is removed afterwards. Your branch stays byte for byte the same — the upgrade is a branch you can look at, merge, or throw away.

- `needs you` means the apply could not finish cleanly; the branch this run created is removed again and the line says why in plain words. (A crash so hard the script itself dies can still loose dangling git objects — harmless garbage `git gc` cleans up, never lost work.)
- Conflicts the upgrade can resolve itself are resolved by the printed paste block, which the script pastes for you.
- Running it again changes nothing: finished projects are reported as `upgraded earlier`.
- Stopping it halfway (Ctrl-C, crash) leaves each project either untouched or finished; rerun the same line and it picks up the rest.
- Two runs at the same time in one project are impossible: the second one says `another upgrade is running here` and changes nothing. A lock left behind by a crashed run is taken over automatically.
- Git hooks: upgrade commits run inside a git worktree, so your project's hooks apply exactly as in a normal commit. A hook that blocks the commit marks the project `needs you` instead of half-finishing.

Total typed so far: **4 lines for all projects** (3 once the script is on main).

## 5. Keep or throw away, per project

For each `upgraded` project the script printed its own lines with the real path filled in — copy them exactly as printed, including the quotes (they survive spaces and accents). They look like this:

```bash
cd '/home/you/projects/<name>' && git merge --no-ff afol-upgrade-<sha>
```

Paste the merge line to keep the upgrade (one per project you want; only these count as extra lines).
Good: merge succeeds and `git log` shows a merge commit. Look at the diff first with `git diff HEAD afol-upgrade-<sha>` if you want.
To throw an upgrade away instead, paste the discard line (`git branch -D ...`). Nothing is lost either way until you choose — the branches just sit there.

## 6. Undo after merging

Because the merge line always uses `--no-ff`, undo is always the same form — a revert, never a reset. It touches only tracked files; your ignored files (`.env`, databases, caches) and uncommitted work are never deleted.

```bash
cd '/home/you/projects/<name>' && git revert -m 1 --no-edit HEAD
```

The script prints this line per project, ready to paste. It works when run right after the merge, while the merge commit is still the newest one. If you committed other work after the merge, find the merge commit with `git log --oneline` and run `git revert -m 1 --no-edit <that sha>` instead — same form, different sha.

Good: a new commit appears that puts the tracked files back exactly as they were before the upgrade, and `git status` shows your own files untouched.
If git refuses with "your local changes would be overwritten", **nothing was changed**: you have uncommitted edits in files the revert needs to touch. Either commit them or set them aside with `git stash`, paste the revert line again, then `git stash pop`. Never use `git reset --hard` or `git clean` for this — they delete uncommitted and ignored files for good.

## 7. Leftover files after interrupted upgrades

If an upgrade is ever killed mid-write (crash, power), small orphan `.tmp` files can remain under the project — the script's worktree design means they never reach your branch. After a crash, rerun line 3 of 3; stale worktrees are cleaned up automatically.
