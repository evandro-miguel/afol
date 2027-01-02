# Resolving update conflicts

`afol update apply` writes nothing while any conflict remains. A conflict means
the project file differs both from the incoming template and from every
version AFOL can account for, so AFOL cannot tell whether the difference is
your content or an outdated copy. There is no resolve command and no force
flag; you decide per file, by hand, then rerun `afol update apply`.

## Exit 1: keep your version

If the file is project content that should stay yours, tell AFOL once and it
will never touch the file again:

1. Open `.agents/manifest.json`.
2. Add the file's exact full path (for example `AGENTS.md`, not a folder) to
   the `ownership.project-owned` array.
3. Rerun `afol update apply`.

Cost: a project-owned file gets no later AFOL fixes. AFOL updates will skip it
even when the template improves it, so mark only files whose content is really
yours.

Adding template paths to `ownership.project-owned` is a safe manifest edit.
Any other manifest edit (changed command aliases, removed ownership entries,
edited keys) stays a conflict. If `.agents/manifest.json` itself conflicts —
typical for projects scaffolded by older AFOL versions — copy the incoming
template manifest as your base first (see it with `afol update preview
--verbose`), remove its `managed_hashes` object, then add your paths to
`ownership.project-owned`.

## Exit 2: take the template version

If the file is AFOL machinery (indexes, rule files, generated docs), an old
copy can break or mislead a new AFOL. Copy the incoming template content over
your file — `afol update preview --verbose` shows it — then re-add any lines
of yours that still apply, and rerun `afol update apply`.

Files under generated paths (`.afol/data/events`, `.afol/data/index`,
`.afol/tmp`) cannot be kept: they are rebuilt by AFOL and the template always
wins there.

## Verify

After the rerun finishes with exit code 0, `afol validate project --strict`
must pass directly. Files you marked project-owned keep your bytes exactly;
check one with `git diff` before committing the upgrade.
