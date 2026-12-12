# Known limitations

- This is alpha software. Experimental command contracts may change.
- Linux x64 is the supported source-execution target.
- Linux metadata checks use Bun FFI and the `llistxattr` interface from
  `libc.so.6`. Validation covers glibc and filesystems with POSIX ACLs.
  musl and SELinux deployments have not been validated. Visible labels
  such as `security.selinux` can block replacements. Inspection failures
  also stop writes. See [metadata limitations](upgrade-and-rollback.md)
  before maintaining a shared or labeled checkout.
- WSL2 is supported from observed local smoke, not from a hosted matrix.
- Native Windows is experimental. Do not depend on it for production work.
- macOS and ARM release assets are not provided.
- The alpha is source-only. A source tag does not promise a standalone binary
  or registry package.
- Hosted CI covers Linux x64 regression paths only; local exact-SHA validation
  remains the source-release gate.
- Binary publication, attestations, hosted updates, and global installation
  are outside the documented alpha contract.
- AFOL is not a multi-user authentication or sandbox boundary.
- Bun is required to build and test from source.
- The transition-admission repair path has a known terminal-session limitation.
- Evolution, fleet, memory/library adoption, telemetry, and receipts are
  outside the stable alpha contract.
- Codex reads the root `AGENTS.md` directly. The adapter lifecycle is a stable
  alpha surface, but its only optional integration is the exact Antigravity
  workspace rule `.agents/rules/afol.md`; a user may need to activate it in the
  IDE.
- Coverage numbers in engineering notes apply to selected surfaces unless a
  document says otherwise.
