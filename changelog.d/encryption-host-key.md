**The key that opens your encrypted sign-ins can come from a secret file of your host, apart from your data disk.**

### Added
- `gbrain custody` and **Set up encryption** on the dashboard use a machine key file that is there already, such as `/etc/secrets/gbrain-machine-key`, and never write over it. A copy of the data disk alone then opens nothing, and an update that empties the home folder no longer loses the key. Before, both refused an existing file, so in a container the key was lost with the next update unless it was on the data disk.
- `gbrain custody machine-key make --out <file>` makes such a key without printing it.

### Fixed
- When the machine key is missing or another one, the dashboard said that encryption is on. It now says that the saved sign-ins can't be opened and where the key file should be, and the recovery key opens them again right there. `gbrain serve` says it in its log when it starts.
