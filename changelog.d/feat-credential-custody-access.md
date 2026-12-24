**Tell a program where a stored credential is, or an agent that it is ready, only when you name both in a policy file.**

### Added
- `~/.gbrain/custody-policy.yaml` says which program may ask about which encrypted credential. Without it, only the owner's command line sees them. `gbrain custody doctor --grant <id> --principal <who>` prints a grant to paste, and no gbrain command writes the file. A mistake anywhere in it denies everything, and doctor names the line. On a machine with `/etc/gbrain/custody/`, only the administrator's policy there counts.
- `gbrain/credentials`, for your own programs, gives the path of a granted file and never its contents.
- Two read-only MCP tools, `credentials_list` and `credentials_status`, answer with names, types and `ready` or `unavailable`. A token has to name them, and the policy has to grant the credential to that token. They aren't listed for anybody else. On a brain that serves several people, only a connection that is bound to the brain's owner gets an answer.
- `gbrain custody put --source <path>` records the file that programs read. The two have to hold the same bytes, and gbrain never changes that file.
- `gbrain custody accept` names the programs that a policy already lets in, and then needs `--allow-existing-grant`.

### Changed
- `gbrain custody list`, `status` and `doctor` also check the file that programs read. They say when it is missing, open to others or in a folder of pages.

### Fixed
- **An interrupted `gbrain custody init --start-over`** is named with its new keys, and the next command that writes finishes it. If its new store is missing, as in a folder that was copied halfway, every command refuses and changes nothing. `init --start-over` is the way out then.
- **After a start-over without the old recovery key,** `gbrain custody doctor` prints how to bring the old credentials back with the old machine key.
- **`gbrain custody get` no longer picks a version by itself** when copies from two backups wait for your yes. It lists them, and `--version` chooses.
- **A `gbrain custody` command that is told to stop right after it starts** begins nothing new, so it leaves no folder behind.
- **The recovery script** (`open-custody-backup.py`) also works in a folder that hands its group on to new folders. It used to stop there and blame the disk.

<!-- behavior-change: custody_program_access -->
