**Sync personal skills across machines with owner-only follow, and share team skills through known-name and secret scrubbing with hash-bound proposals.**

<!-- behavior-change: skills_loop_follow_share -->

### Added
- Added personal skill follow via `gbrain skills personal-source` and `gbrain skills follow-dir`, provisioning a dedicated `owner_only` skills source (`personal-skills` by default) on single-owner personal brains — repo-less, `--db-only`, or git-backed — without modifying the `default` memory source, while refusing shared or team brains and requiring one-time owner consent (`--yes`, exit 3 otherwise).
- Added file-plane `skills.follow.enabled`, `skills.follow.publish`, and `skills.follow.source` settings (plus `--no-publish`) so `activate`, `undo`, and `retire` stay completely engine-free when disabled and perform non-blocking auto-publish, revision-checked rollback, and remote delete when enabled.
- Added receiving-machine validation for followed skills that verifies SHA-256 hashes, enforces `audience: owner` in materialized `SKILL.md` frontmatter, runs lint, size, and secret checks before a dot-staged atomic swap, quarantines bad revisions (reported by `gbrain doctor` as `skill_follow_health`), removes deleted or revoked skills fail-closed, appends followed folders behind user harness folders so local skills win name clashes, and prints a one-line inspect or undo notice for remote-origin updates.
- Enforced multi-credential owner isolation for `owner_only` skill sources so only credentials bound to the enabled brain owner (without an attested non-owner actor, room audience, or live slug fence) may read or publish, and revoking one owner credential leaves others working without widening access.
- Added team skill sharing via `gbrain skills share` that scans against the brain's `known_names` roster and secret rules (failing closed when `known_names` is unreachable), previews exact outbound files, byte counts, and hashes with `--dry-run`, exits 3 (`confirmation_required`) without `--yes`, and writes a non-publishing proposal artifact (`proposed`) that publishers inspect (`--list`, `--show`), approve bound to immutable hashes (`--approve [--expect-hash <sha256>] --yes`), or reject (`--reject`). `gbrain skills check --target shared` now also runs the live `known_names` check.

### Fixed
- Observed skill capture now caps concurrent detached hook runners at 4 per pass via batch cursor files while still delivering every newly observed save once.
