**Your saved keys and sign-ins are encrypted once you've confirmed a recovery key.** The file `~/.gbrain/credentials.json` was readable text until now, so any copy of the `.gbrain` folder held every key in it.

### Added
- Confirming the recovery key of `gbrain custody` also encrypts the saved API keys, passwords and Google sign-ins. GBrain opens them by itself on this computer, also in a server that is already running. If you confirmed one before this release, the next save encrypts them, or run `gbrain creds encrypt`. Then make a new backup with `gbrain custody backup`, unless storage is set up.
- `gbrain creds decrypt` writes the file back exactly as it was. Run it before you go back to an older GBrain, which refuses the encrypted file and leaves it as it is.
- `gbrain backup create` takes the encrypted file along, without the key that opens it. A restored one stays closed until you accept its key with `gbrain custody accept`. A readable one is still left out, and the backup now says so.

### Changed
- Saving a key is refused when `credentials.json` holds the sign-in to a remote brain. Before, the save replaced that sign-in.
- With a lost machine key, saved keys can't be used until you run `gbrain custody machine-key new` with the recovery key. In a container, keep the machine key's folder on a volume.

### Known limits
- Nothing is encrypted until you set up `gbrain custody` and confirm the recovery key, because without that key a lost machine key would lose every saved key.
- A program that runs under your account can still read the keys. Copies made before the encryption stay readable.
- `gbrain backup create` works only for PGLite brains. For a Postgres brain, copy `credentials.json` with the other files of the server.

<!-- behavior-change: saved_keys_encrypted_gbra2075 -->
