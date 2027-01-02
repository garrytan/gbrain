**A second ChatGPT or Claude account only syncs into the source you named for it.**

### Changed
- The source belongs to the sign-in. After you sign in again under the same name, GBrain asks for it once more and prints the command with the one from before. On a brain with several computers, name it once on each that signs in. `gbrain connectors status` shows the source.
- On Postgres, a second account syncs as its own kind of job, `connector-sync-account`. Update GBrain on each computer that runs a worker; an older one leaves these jobs waiting.

### Added
- If Git has commits with files that hold your saved keys, `gbrain custody doctor` and `gbrain doctor` say so once encryption is on. A key committed before that can still be read there, so replace it at its service.

### Fixed
- The command to let a purged conversation back in names the account it belongs to.
