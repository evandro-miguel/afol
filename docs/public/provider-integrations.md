# Codex and Antigravity integration

AFOL's canonical project instructions live in the root `AGENTS.md`; Codex
reads that file directly. AFOL does not select a model, call a provider
service, or manage credentials.

## Optional Antigravity workspace rule

The sole optional adapter manages one exact file:
`.agents/rules/afol.md`. It does not own the `.agents/` directory or any other
file. Its managed content points Antigravity back to the canonical
`../../AGENTS.md` instructions.

Antigravity may require the user to activate the workspace rule in the IDE.
Open the project in Antigravity and use its Rules or Customizations controls
when activation is needed. AFOL cannot activate an IDE setting for the user.
Google's [Getting Started with Antigravity IDE codelab](https://codelabs.developers.google.com/getting-started-agy-ide)
documents workspace rules under `your-workspace/.agents/rules/`.

## Adapter lifecycle

The adapter lifecycle is a stable alpha surface. Preview each mutation first:

```bash
afol adapter list
afol adapter enable antigravity --dry-run
afol adapter sync antigravity --dry-run
afol adapter disable antigravity --dry-run
```

Apply the reviewed action explicitly:

```bash
afol adapter enable antigravity
afol adapter sync antigravity
afol adapter disable antigravity
```

`enable` creates the exact rule when it is missing. `sync` reconciles the
managed rule after `AGENTS.md` changes. `disable` removes only the AFOL-managed
rule; a user-owned file remains in place.

## Managed-file safety

AFOL recognizes ownership only for the exact managed content, including this
marker:

```text
<!-- AFOL-MANAGED: provider=antigravity source=AGENTS.md version=1 -->
```

AFOL may write only `.agents/rules/afol.md` and only when the file is missing
or already has the exact managed form. An unmarked, edited, symlinked, or
otherwise user-owned file is preserved. The command reports a conflict and
makes no file changes; resolve the conflict explicitly rather than forcing an
overwrite.

## Codex ↔ Antigravity handoff

Use this checklist for the only supported handoff:

- Put shared project instructions in root `AGENTS.md`; Codex reads it directly.
- If Antigravity is used, preview and then enable the exact
  `.agents/rules/afol.md` adapter file.
- Activate the workspace rule in the Antigravity IDE when the IDE requires it.
- After changing `AGENTS.md`, preview and sync the adapter again.
- If a conflict is reported, preserve the user-owned file and resolve it
  explicitly before retrying.


## Parallel feature worktrees

Use one named branch and Git worktree per independent feature, leaving the
primary checkout available. Codex can create the worktree, or an operator can
use Git:

```bash
git worktree add -b feature/search ../project-search HEAD
cd ../project-search
afol n improve-search -t "Implement ranked results"
afol session list --json
```

Create the AFOL session inside the assigned checkout (initialize AFOL there
first if the project scaffold is missing). `new` binds its session to the
current Git context. Record the returned session ID and expected feature
branch. Before work and on each resume, run this read-only guard in that
checkout, substituting the actual session ID:

```bash
session_id="YOUR_SESSION_ID"
afol session bind --session "$session_id" --dry-run --json
afol session list --strict --session "$session_id" --branch feature/search --json
```

The first command previews a proposed binding; it does not prove a binding
already exists or grant permission to write one. The strict list command
returns nonzero if the exact branch/worktree binding is absent, the session is
not open, or the effective source is not the context (including an inherited
`AFOL_SESSION` override). Stop and inspect ordinary `session list --json` when
the guard fails. An operator may review a dry run and explicitly bind from the
correct checkout if necessary; binding and switching retain their interactive
approval requirements. Do not silently rebind or use global fallback.

Use explicit `-S <session-id>` on lifecycle commands in parallel work. Record
each worker's distinct task and intended files, run its verification in the
same worktree, and open a separate reviewed PR. AFOL coordination is advisory,
not a lock or a guarantee against conflicting changes. Workbench selectors and
bindings are local checkout state; don't copy or symlink the entire `.afol`
tree or commit local state. Check that `.afol/wb/.active_session`,
`.afol/wb/session-context.json` and local locks are ignored before committing.

Keep build caches and large generated assets out of Git; reuse only
tool-supported immutable caches, never mutable project state across workers.
Choose a worktree retention limit appropriate for disk space; remove only clean,
completed worktrees with Git. For Unreal or another editor with shared mutable
engine state, assign one writer and serialize editor/build jobs rather than
launching competing writers. Leave the primary checkout and other workers'
uncommitted state untouched.
