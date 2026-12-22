**`gbrain auth` now uses the brain you name with `--brain`.**

### Fixed
- `gbrain auth` now uses the brain you name with `--brain`, `GBRAIN_BRAIN_ID` or a `.gbrain-mount` file, and prints that brain's name on stderr. An unknown or disabled brain is refused. In a folder set to another brain, use `--brain host` for this computer's own keys.
- `gbrain connect --register` passes the brain you name on to `gbrain auth`.
- `gbrain bootstrap harness`, `gbrain bootstrap uninstall` and `gbrain bootstrap verify` work only on this computer's own brain, and now say so when you name another one.
- `gbrain google` works only on this computer's own brain, and now says so when you name another one.
- `gbrain mcp expose` and `gbrain skills personal-source`, `follow-dir` and `share` also work only on this computer's own brain, and say so when you name another one.
- In a folder set to a brain that can't be used, `gbrain auth`, `gbrain access` and `gbrain google` now stop and ask you to name one with `--brain`.
- On a computer that uses a brain on another machine, `gbrain auth` now tells you to run it on that machine.
