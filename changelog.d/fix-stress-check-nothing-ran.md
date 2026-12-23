**The stress check no longer fails a pull request because its random pick was a test file that is switched off.**

### Fixed
- When a changed test helper has many importers, the stress check samples ten of them. If nothing runs in a sampled file because its test switch is off, the check now says `nothing ran` and stresses the next importer instead. It never counts such a file as a pass, and it still fails when a changed test file runs nothing.
- The test that installs the packed Postgres driver now runs in CI. It sat behind a switch that no job set, so it had never run there.
