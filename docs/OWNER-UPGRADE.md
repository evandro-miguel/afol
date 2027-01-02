# Owner upgrade: from the merge to upgraded projects

One page. Every line was tested by copying it exactly on Linux; lines only tried on Linux are marked.
Run everything in order. `~/afol-repo` below means your AFOL repository checkout — use your real path.

## 1. Merge the release candidate (once, on GitHub)

Open <https://github.com/evandro-miguel/afol/pull/99> and press **Merge** (it is a draft: mark ready first).
Good: the pull request shows "Merged". If GitHub reports conflicts instead, stop — the merge was tested clean, so something else changed; keep the message.

## 2. Update your installed afol (once)

```bash
cd ~/afol-repo
git log --oneline -1   # BEFORE: old revision, e.g. 6861ca1
git fetch origin
git checkout main
git pull --ff-only origin main
bun install --frozen-lockfile
./afol --version       # good: afol 0.1.0-alpha.1, exit 0
git log --oneline -1   # AFTER: newer than BEFORE — that difference is the proof
```

Good: no error output, the after-revision differs. If `git pull` says it cannot fast-forward,
your checkout has local commits — run `git status`, keep the output, stop; do not force anything.
(Linux-tested; identical in WSL.)

## 3. Upgrade one project

Inside the project root, four lines (Linux-tested; WSL identical):

```bash
cd ~/my-project && git add -A && git commit -m "before afol upgrade"
~/afol-repo/afol validate project --strict --json 2>/dev/null | python3 -c "import json,sys; print('strict-before failures:', sum(1 for c in json.load(sys.stdin).get('checks',[]) if not c.get('ok')))"
S=$(~/afol-repo/afol new upgrade -t "T-01 Apply scaffold update" --no-spec-required --reason upgrade | sed -n 's/^session created: //p')
~/afol-repo/afol st T-01 && ~/afol-repo/afol update apply --session "$S" --task-id T-01 --reason upgrade
```

Three outcomes of the apply:

- **Exit 0**: done — go to the check below.
- **Exit 4 with conflict lines**: the output prints one `python3 -c '...'` block.
  Copy that whole block, paste it once, press enter, then run the apply line again
  (the third line). One pasted block counts as one command — at most 5 commands total.
- **Any other exit, or no printed block**: stop and keep the output; the tree is untouched.

Then verify and keep the result:

```bash
~/afol-repo/afol validate project --strict --json 2>/dev/null | python3 -c "import json,sys; print('strict-after failures:', sum(1 for c in json.load(sys.stdin).get('checks',[]) if not c.get('ok')))"
git add -A && git commit -m "afol upgrade"
```

Good: strict-after is `0` or lower than strict-before, and never higher. The upgrade removes
AFOL's own failures; what remains (e.g. old session evidence, `.agents/` payload) is the project's
own pre-existing content, not a regression. If strict-after is higher than strict-before, run
`~/afol-repo/afol local-state rebuild` once and re-check; still higher — keep the output and stop.

## 4. Undo an upgrade

```bash
cd ~/my-project
git log --oneline -3     # find the "before afol upgrade" commit
git clean -ndx           # preview: lists only what reset+clean would delete — read it first
git reset --hard <the before-commit-sha>
git clean -fdx           # deletes exactly what the dry run listed
```

Good: `git status` clean, tree exactly as before the upgrade. If the dry run lists anything
of yours that is not AFOL's, stop and copy it away first. (Linux-tested; WSL identical.)

## 5. The other projects

Same section 3 per project: commit, new+start+apply, paste-if-printed, strict, commit.
Measured cost: 6 typed lines per project without conflicts, at most 8 with them
(first project included). Order suggestion: smallest first, dev-lab last.

## 6. Leftover files after interrupted upgrades

If an upgrade is ever killed mid-write (crash, power), small orphan files can remain:
`.afol/data/mutations/.mutations.jsonl.*.tmp` and empty lock dirs under `.afol/wb/.locks`.
They are inert. Once no afol command is running and strict passes, delete them:

```bash
find .afol/data/mutations -name '.mutations.jsonl.*.tmp' -delete   # Linux-tested; WSL same
```

Never delete anything else under `.afol/` by pattern.

## If something looks wrong

Stop, keep the exact output, and undo with section 4. Every upgrade is all-or-nothing:
a conflicted or killed apply never leaves a half-written tree behind a successful exit.
