**Older release retries no longer move current version pointers backwards.**

### Fixed
- Added a monotonic release-pointer guard (`scripts/release-pointer-guard.ts`) checked live before advancing `latest-stable`, force-pushing the template repository `main` branch, and force-pushing the `codex-plugin` branch in `.github/workflows/release.yml`.
- Retrying an incomplete or never-published older release still repairs its `v<VERSION>` assets while skipping pointer updates whenever the target version is behind `max(latest-stable, stable)`, preserving same-version retries, forward promotion, and fail-closed API error handling.
