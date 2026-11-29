**The nightly plugin and Hermes install checks pass again, and two CI jobs no longer fail when the Ubuntu package mirror is slow.**

### Fixed
- The Claude Code plugin check now validates the same slim plugin tree a release publishes, built by the new `scripts/assemble-plugin-dist.sh`. Claude Code 2.1.332 warns about a CLAUDE.md file at a plugin root, and the old check validated the whole repository, so strict validation failed every night since the pin moved. The release workflow builds its published plugin tree with the same script.
- The Hermes install check no longer hangs on optional system packages. The installer runs with `sudo` and `cargo` refused, so it skips ripgrep and ffmpeg, and each attempt is bounded at three minutes with a clean retry. The pinned Hermes commit and its digest check are unchanged.
- The admin browser test job installs the Chromium shell without its optional font packages, which removes the apt step that failed during a mirror outage.

### Changed
- The moving-HEAD sync pass tests are split into two files with a shared fixture, so neither file runs near the per-file time cap. Every test and assertion is unchanged.
- Two contributor docs lines that had gone stale are corrected.
