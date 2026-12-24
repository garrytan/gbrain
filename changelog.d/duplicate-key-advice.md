**The command GBrain prints when a saved key already exists now names the account, so following it no longer replaces a different key.**

### Fixed
- `gbrain creds set <provider> --account <account>` refused a duplicate with a command that left the account out. Running that command replaced the provider's `default` key, and its old value was gone. If there was no `default` key, it saved a new one there. The message now prints the same provider and account.
- The other advice for a refused save, and its error reference, no longer drop the account either.

Reported by @Masashi-Ono0611 in #13947.
