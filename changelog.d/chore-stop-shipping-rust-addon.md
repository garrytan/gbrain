**Releases no longer carry the first Rust engine's addon, and gbrain says so instead of trying to download it.**
<!-- behavior-change: rust_engine_retired_gbra1976 -->

### Removed
- The Rust engine addon files for linux-x64-glibc and darwin-arm64 are gone from releases, together with the release jobs that built, attested and tested them.
- `gbrain engine install rust` no longer downloads anything. It refuses with `rust_engine_retired`, names the last release that can open a brain on that engine, and says how to go back to PGLite or Postgres.
- `gbrain post-upgrade` and automatic upgrades no longer download the addon. `gbrain post-upgrade` warns a brain that uses the Rust engine or its shadow mode; other brains see nothing.

### Changed
- The release dry run is now `gh workflow run release.yml -f dry_run=true` (it was `addon_dry_run`). It still builds and tests the gbrain binaries and publishes nothing.
