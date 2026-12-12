# Update, rollback, and remove the source checkout

The AFOL alpha is source-only. Keep the repository checkout separate from
projects initialized by AFOL; project state under `.afol/` is owned by the
project and is not replaced by updating the source checkout.

## Upgrade Bun first

Run `bun --version` in your shell and on each automation runner before
updating AFOL. Use stable Bun 1.4.5 or newer. The source launcher and CLI
check the runtime before dispatch, including help and version requests.
An unsupported runtime exits with code 2 before project changes. Upgrade
Bun in that environment, then retry. If you cannot upgrade yet, keep your
previous working checkout and its matching lockfile.

## Verify the current checkout

Run these commands from the AFOL repository root:

```bash
git status --short
git rev-parse HEAD
bun install --frozen-lockfile
./afol --version
```

Do not update a checkout with unrelated uncommitted changes. Record or commit
your work first, or use a separate clean worktree.

## Update the source checkout

Fetch the reviewed source history, fast-forward `main`, reinstall the pinned
dependencies, and run a smoke check:

```bash
git fetch --tags origin
git switch main
git pull --ff-only
bun install --frozen-lockfile
bun run public:audit -- .
./afol --version
```

The source update does not install a global command or modify any initialized
project. Keep the checkout path available to projects through the source-runner
pattern in [Getting started](getting-started.md).

## Review obsolete scaffold files

Preview cleanup from the source checkout with
`./afol bootstrap <target> --dry-run --cleanup-obsolete --verbose`.
Only use `--cleanup-obsolete` without `--dry-run` after checking the list.
AFOL moves verified legacy files to a dated directory under
`.afol/data/migrations/`. It preserves custom skills and shared directories
that contain unverified files. Explicit project ownership takes precedence
over a matching historical hash. To restore an archived file, check the
original path for newer work first and copy back only the reviewed file.

If bootstrap reports a retained transaction directory after interruption,
preserve it outside version control. Its `transaction.json` maps the
original paths to the files under `preimage/`. Compare those files with
your working copy and independent backup before restoring anything.
Do not edit a retained preimage in place. It can share a file with the
working tree through a hard link. Each new transaction directory includes its own Git ignore rule. Never force-add its contents. A retry does not automatically restore
or discard an older transaction. Each move in the record describes
an intended archive operation. Check both locations before restoring
anything. An interruption can occur before the rename takes effect.

On a fresh installation, an active record can list `planned_creations`
and `planned_directories` before writing the first file. They describe
intent only. Check the actual files before taking action. A path on the
plan may never have been created. Existing files still require individual
backups before replacement.

On Linux, AFOL checks managed replacement targets and the update
journal before writing. It stops with `AFOL_METADATA_UNSUPPORTED` when
a file has visible extended attributes (including POSIX access ACLs),
the destination inherits a default ACL, or metadata inspection fails.
This check uses Bun FFI and the Linux C library. It reads attribute names
without copying or removing any values. The shared atomic writer also
checks before replacement, including when refreshing derived indexes.

Keep the original files and journal intact. Review the update in a
separate checkout with ordinary file metadata. Have the project owner
use a metadata-preserving deployment process for the original checkout.
Do not strip attributes just to retry. Other platforms do not provide
this check. Avoid concurrent changes to file metadata during maintenance.

Use a single filesystem for the project root and files being replaced.
Bootstrap uses hard links to retain originals. If a managed replacement
target already has multiple hard links, bootstrap stops before replacing
it. Use a separate checkout to avoid splitting those links. For shared checkouts,
run maintenance as the owner of the existing files and journal with
matching group access. Bootstrap and journal replacements check ownership.
Template updates and rollback recreate managed files with the writing
user and the group assigned by the filesystem. They do not restore the
original UID or GID. If those IDs must stay unchanged, use a separate
checkout and have the owner deploy with metadata preservation. Keep the journal and backups intact.

## Update a project template

Before applying a template update, commit or back up project-owned changes and
run:

```bash
afol update check
afol update preview
afol update apply --dry-run
```

Apply only after reviewing ownership classifications. AFOL journals managed
mutations and reports conflicts instead of silently replacing project-owned
files. Never delete `.afol/` wholesale: it contains task, evidence, and
recovery state.

Installed skills in `.agents/skills/` belong to the project. An update
preserves those files, even if a new project would receive different
instructions. To adopt a revision, compare the relevant skill with the same
file under `src/project-template/.agents/skills/` in the reviewed source
checkout. Merge the guidance you need, retain project-specific instructions
and verify the result with `afol skill show <name>` and `afol v project`.

Save the batch ID printed by a real apply. To inspect the request without
writing, run `afol update rollback --batch-id <id> --reason "<reason>" --dry-run`.
The dry run only previews the request. Removing `--dry-run` starts a real
rollback and checks the targets and backups under lock. Older records
require matching file hashes and may lack original mode information.

## Recover an interrupted project update

Keep the journal, backups and working files together. Save a separate
copy before recovery. Inspect `afol help update` and the reported batch.
A dry run shows the current plan and leaves pending records untouched.
A real apply may reconcile an interrupted batch before recalculating
the plan, so review the intended changes before retrying.

| Observed state | How to proceed |
| --- | --- |
| A managed file conflicts after an interruption | Compare it with your own copy. If you still want the update and there are no new edits, retry the original governed apply. |
| Rollback reports that the batch was already rolled back | Verify the restored files and run `afol update check` before starting another batch. |
| Rollback reports another pending batch | Check the pending batch ID in your update records. Review that batch separately before retrying the original request. Rollback cannot recover a different batch on your behalf. |
| The journal contains an invalid or incomplete JSON line | Preserve the original journal. Compare with an intact copy and inspect the corresponding files and backups. AFOL cannot infer missing bytes. |
| A backup is missing, changed or unverifiable | Stop. Preserve the journal and compare with a known-good independent copy. An empty file and an absent file are different states. |
| `UPDATE_STORAGE_CHANGE` | Keep the original config, lock, journal and backups together. Before updating, explicitly preserve the effective lock, journal and backup paths in the canonical configuration. Do not move an active batch. |
| A legacy record only has a text hash | Invalid UTF-8 and text containing the replacement character U+FFFD cannot be distinguished by the old hash. Use an independent byte-for-byte copy to verify recovery. |

Each new update or rollback phase replaces the journal atomically under
lock. Allow space for a temporary copy of the journal. A partial set of
older rollback preparation records can be cancelled automatically only
when all targets still match the applied batch and no undo was confirmed.

Do not edit the journal to force a retry. If the state is ambiguous,
retain the original files and investigate the reported paths before
making another change.

## Roll back the source checkout

Find the last known-good commit, then use a detached checkout only when the
working tree is clean:

```bash
git log -n 10 --oneline
git status --short
git switch --detach <known-good-commit>
bun install --frozen-lockfile
bun run public:audit -- .
./afol --version
```

This rolls back the source runner without changing project state. To return to
the reviewed branch after diagnosis, use a clean checkout and update it
through the normal pull-request and `main` flow.

## Remove the source checkout

The source runner has no global installation to uninstall. After confirming
the exact checkout path is not an initialized project, move it aside or remove
it using the operating system's normal file-management tools. Initialized
projects retain their `.afol/` state and are unaffected.

The procedure is local and user-scoped. This repository has no hosted update
channel, and this source-only alpha does not publish standalone downloads or
registry packages.
