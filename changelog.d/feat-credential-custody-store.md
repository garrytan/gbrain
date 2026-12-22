**Keep SSH keys and secret files encrypted, and restore them on another machine with one recovery key.**

### Added
- `gbrain custody` stores an SSH private key, an rclone configuration or any secret file up to 1 MiB, encrypted, with its exact bytes. `init` makes two keys that are never kept with the encrypted files. One stays on the machine, and the owner keeps the other in two places away from it.
- `gbrain custody backup` writes one encrypted file, or uploads it to the storage gbrain is set up to use. `gbrain custody restore` opens it on a new machine with the recovery key. It previews first and never replaces a stored credential. Restored credentials stay inactive until the owner types yes at a terminal, for exactly the version shown. No hash, key or option does that instead.
- No command deletes or replaces a stored credential before it has read another copy back and compared it in the same run, unless the owner accepts the loss. A readable file gets its name only when it is complete. On a disk that can't do that, such as many USB drives and network folders, gbrain refuses to write one. A command that fails or is stopped deletes only the files that it made itself and still holds open. After a kill gbrain deletes nothing, and `gbrain custody status` names what is left, with the line that removes it. `get --replace` never replaces a file with a private age or gbrain key anywhere in it.
- A credential counts as protected only after an upload that reads back exactly, a recovery key confirmed from a saved copy, and a complete trial restore. `gbrain custody status`, `gbrain custody doctor` and the local `gbrain doctor` say what is missing. Storage on this machine never counts, also under another name or when it moves here later. An encrypted file that gbrain does not know, or a damaged note about a stopped command, makes the strict check fail instead of passing unnoticed.
- Backups are standard age files. A short Python script, published with the guide, opens and checks them with age 1.3 or later and no gbrain: docs/guides/credential-custody.md.
- `gbrain custody` and `gbrain backup` name a global flag they cannot read without repeating its value, because the value may be a secret typed in the wrong place.

### For contributors
- The verify job installs a pinned, checksummed age release. It fails if the encrypted files stop opening with it, or if the guide's script and gbrain give different answers for the same good, damaged or forged backup (test/custody-stock-age.test.ts, test/custody-guide-script.test.ts).

<!-- behavior-change: custody_encrypted_credentials -->
