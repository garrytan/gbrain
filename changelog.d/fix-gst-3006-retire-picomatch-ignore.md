**Dependency scans for the admin UI no longer carry an expiring picomatch ignore entry.**

### Fixed
- Removed `admin/osv-scanner.toml` after GitHub Advisory Database and OSV withdrew `GHSA-fc5q-39xc-vjpf`, keeping dependency audits clean past 2026-12-17 without altering `admin/package.json` or `admin/bun.lock`.
- Guarded the empty admin ignore array in `scripts/ci-dependency-audit.sh` so older bash shells with `set -u` run cleanly when no ignore entries exist.
