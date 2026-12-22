**`gbrain auth` now uses the brain you name with `--brain`.**

### Fixed
- `gbrain auth` now uses the brain you name with `--brain`, `GBRAIN_BRAIN_ID` or a `.gbrain-mount` file, and prints that brain's name on stderr. An unknown or disabled brain is refused. In a folder set to another brain, use `--brain host` for this computer's own keys.
- `gbrain connect --register` passes the brain you name on to `gbrain auth`.
- `gbrain bootstrap harness`, `gbrain bootstrap uninstall` and `gbrain bootstrap verify` work only on this computer's own brain, and now say so when you name another one.
- `gbrain google` works only on this computer's own brain, and now says so when you name another one.
