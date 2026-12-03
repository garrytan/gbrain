**Real Git repositories with tracked symlinks, nested skill directories, and multi-thousand-chunk embedding backfills now add, import, and embed cleanly without spurious failures.**

<!-- behavior-change: real_repo_onboarding_fixes -->

### Fixed
- Managed `gbrain sources add`, `reclone`, and worktree manifest verification now hash tracked Git symlinks (`120000`) from their `readlink` target bytes with a domain-separated `symlink:<sha256>` tag (plus `core.symlinks=false` stub parity) and allow verified tracked symlink leaves during staged clone flushes without ever following link targets; symlinked parents, regular files replaced by symlinks, submodules, and non-Git `tree`-scope symlinks still refuse `writer_manifest_unsafe`.
- Managed directory imports (`gbrain import <dir>`) now skip reserved skill paths (`skills/` at any depth and `skillpack.json`) with a stderr summary and skip paths beneath symlinked parent folders cleanly with exit code 0 instead of counting them as fatal errors, while explicit single-file imports of reserved skill paths still refuse with `skill_bundle_required`.
- Capped embedding backfills (`gbrain embed --stale --yes` and `--max-usd`) now wait for in-flight reservations to settle, halve multi-input sub-batches when remaining headroom is tight, persist already-paid prefix vectors and settle per-page budgets proportionally when a cap stops mid-batch, include contextual title wrappers and pricing overrides in pre-flight estimates, and explain reservation-ceiling stops transparently in the verdict.
