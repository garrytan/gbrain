**Sync personal skills across machines with owner-only follow, and share team skills through known-name and secret scrubbing with hash-bound proposals.**

<!-- behavior-change: skills_loop_follow_share -->

### Added
- Personal skill follow (`gbrain skills personal-source` and `gbrain skills follow-dir`): provisions a dedicated `owner_only` skills source (`personal-skills` by default) on single-owner personal brains — repo-less, `--db-only`, or git-backed — without modifying the `default` memory source, and refuses shared or team brains. Requires one-time owner consent (`--yes`, exit 3 otherwise).
- File-plane `skills.follow.enabled`, `skills.follow.publish`, and `skills.follow.source` settings (plus `--no-publish`): when disabled, `activate`, `undo`, and `retire` remain completely engine-free; when enabled, `activate` publishes non-blockingly, `undo` performs a revision-checked rollback, and `retire` deletes remotely.
- Receiving-machine safety for followed skills: verifies SHA-256 hashes, stamps `audience: owner` in materialized `SKILL.md` frontmatter, runs lint/size/secret checks before a dot-staged atomic swap, quarantines bad revisions (reported by `gbrain doctor` as `skill_follow_health`), removes deleted or revoked skills fail-closed, appends followed folders behind user harness folders so local skills win name clashes, and prints a one-line inspect/undo notice for remote-origin updates.
- Multi-credential owner isolation for `owner_only` skill sources: only credentials bound to the brain owner may read or publish, and revoking one owner credential leaves others working without widening access.
- Team skill sharing (`gbrain skills share`): scans against the brain's `known_names` roster and secret rules (failing closed when `known_names` is unreachable), previews exact outbound files, byte counts, and hashes with `--dry-run`, exits 3 (`confirmation_required`) without `--yes`, and writes a non-publishing proposal artifact (`proposed`) that publishers inspect (`--list`, `--show`), approve bound to immutable hashes (`--approve [--expect-hash <sha256>] --yes`), or reject (`--reject`). `gbrain skills check --target shared` now also runs the live `known_names` check.

### Fixed
- Observed skill capture now caps concurrent detached hook runners at 4 per pass via batch cursor files while still delivering every newly observed save once.
