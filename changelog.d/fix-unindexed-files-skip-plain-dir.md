**The nightly unindexed-files check no longer warns about a source registered on a plain directory.**

### Fixed
- The `unindexed_files` cycle phase now skips a source whose root is a plain directory rather than a Git checkout, with reason `sync_not_applicable`, the same way the sync phase already does. Before, that source landed in `errors` and the phase reported `warn` every run, although a plain directory has no committed files to check.
