**Upgrade the admin dashboard's transitive `semver` dependency to `6.3.2` to clear advisory `GHSA-rfgr-cjwv-66j6`.**

### Fixed
- Add a `"semver": "^6.3.2"` override in `admin/package.json` and update `admin/bun.lock` so `@babel/core` and `@babel/helper-compilation-targets` resolve `semver@6.3.2` instead of `6.3.1`, unblocking the `dependency-audit` CI job without changing root dependencies or admin build output.
