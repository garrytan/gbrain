**Keep SSH keys and secret files encrypted, and restore them on another machine with one recovery key.**

### Added
- `gbrain custody` stores an SSH private key, an rclone configuration or any secret file up to 1 MiB, encrypted, with its exact bytes. `init` makes two keys that are never kept with the encrypted files. One stays on the machine, and the owner keeps the other in two places away from it.
- `gbrain custody backup` writes one encrypted file, or uploads it to the storage gbrain is set up to use. `gbrain custody restore` opens it on a new machine with the recovery key. It previews first, replaces nothing without being asked, and keeps a backup it cannot vouch for inactive until the owner accepts it.
- A credential counts as protected only after an upload that reads back exactly, a recovery key confirmed from a saved copy, and a complete trial restore. `gbrain custody status`, `gbrain custody doctor` and the local `gbrain doctor` say what is missing.
- Backups are standard age files, so age 1.3 or later opens them without gbrain. The guide has the steps: docs/guides/credential-custody.md.
- `gbrain custody` and `gbrain backup` name a global flag they cannot read without repeating its value, because the value may be a secret typed in the wrong place.

### For contributors
- The verify job installs a pinned, checksummed age release and fails if the encrypted files stop opening with it (test/custody-stock-age.test.ts).

<!-- behavior-change: custody_encrypted_credentials -->
