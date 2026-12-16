**Updated the admin UI Vite dev dependency to 6.4.6 to resolve critical advisory GHSA-p4f5-76q4-ffq7.**

### Fixed
- Bumped `vite` from `^6.4.5` to `^6.4.6` in `admin/package.json` and refreshed `admin/bun.lock` to `vite@6.4.6` so `bun audit` and dependency-audit checks pass with zero advisories while keeping the built `admin/dist/` assets byte-identical.
