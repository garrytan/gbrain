**Rerunning the one-line installer no longer downgrades a newer gbrain, and it always installs the release the `stable` tag names.**

### Fixed
- The installer reads the version from the `stable` tag's `VERSION` file. Before, it followed GitHub's Latest release, which can point at another release after a rollback or while `stable` trails a newer build.
- A rerun keeps an attested gbrain that is newer than stable (an alpha build, say) instead of replacing it with the older stable build. A build the stable record has withdrawn is still replaced. `--version` still installs exactly the release it names.
