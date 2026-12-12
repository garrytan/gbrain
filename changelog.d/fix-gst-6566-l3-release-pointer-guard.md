**Older release retries no longer move current version pointers backwards.**

### Fixed
- Added a monotonic release-pointer guard (`scripts/release-pointer-guard.ts`) checked live before advancing `latest-stable`, updating the template repository `main` branch, and updating the `codex-plugin` branch in `.github/workflows/release.yml` using observed-OID `--force-with-lease` pushes with no unconditional fallback.
- Retrying an incomplete or never-published older release still repairs its `v<VERSION>` assets while skipping pointer updates whenever the target version is behind `max(latest-stable, stable, destination-branch)`, preserving same-version retries, forward promotion, verified bootstrap, and fail-closed API or branch-state error handling.
