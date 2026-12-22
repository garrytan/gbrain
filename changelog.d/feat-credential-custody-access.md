**Tell a program where a stored credential is, or an agent that it is ready, only when you name both in a policy file.**

### Added
- `~/.gbrain/custody-policy.yaml` says which program may ask about which encrypted credential. Without it, only the owner's command line sees them. `gbrain custody doctor --grant <id> --principal <who>` prints a grant to paste, and no gbrain command writes the file. A mistake anywhere in it denies everything, and doctor names the line. On a machine with `/etc/gbrain/custody/`, only the administrator's policy there counts.
- `gbrain/credentials`, for your own programs, gives the path of a granted file and never its contents.
- Two read-only MCP tools, `credentials_list` and `credentials_status`, answer with names, types and `ready` or `unavailable`. A token has to name them, and the policy has to grant the credential to that token. They aren't listed for anybody else, and members other than the brain's owner are refused.
- `gbrain custody put --source <path>` records the file that programs read. The two have to hold the same bytes, and gbrain never changes that file.
- `gbrain custody accept` names the programs that a policy already lets in, and then needs `--allow-existing-grant`.

### Changed
- `gbrain custody list`, `status` and `doctor` also check the file that programs read. They say when it is missing, open to others or in a folder of pages.

<!-- behavior-change: custody_program_access -->
