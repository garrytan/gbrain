**`gbrain auth` now uses the brain you name with `--brain`.**

### Fixed
- `gbrain auth` now uses the brain you name with `--brain`, `GBRAIN_BRAIN_ID` or a `.gbrain-mount` file, and prints that brain's name on stderr. When `DATABASE_URL` or `GBRAIN_DATABASE_URL` decides which database this computer's own brain is, it says that too. An unknown or disabled brain is refused. In a folder set to another brain, use `--brain host` for this computer's own keys.
- `gbrain connect --register` passes the brain you name on to `gbrain auth`.
- `gbrain bootstrap harness`, `gbrain bootstrap uninstall` and `gbrain bootstrap verify` in a bootstrap workspace work only on this computer's own brain, and now say so when you name another one. Where `gbrain setup` made the connection, `bootstrap verify` still checks the brain that connection uses.
- `gbrain google` works only on this computer's own brain, and now says so when you name another one.
- `gbrain mcp expose` and `gbrain skills personal-source`, `follow-dir` and `share` also work only on this computer's own brain, and say so when you name another one.
- In a folder set to a brain that can't be used, `gbrain auth`, `gbrain access`, `gbrain guests`, `gbrain library` and `gbrain google` now stop and ask you to name one with `--brain`. They also stop when a `.env` file there sets `GBRAIN_BRAIN_ID` to a value gbrain doesn't take, such as one with a `${...}` placeholder.
- On a computer that uses a brain on another machine, `gbrain auth` now tells you to run it on that machine.
- When this computer's own brain is new or on PGLite, `gbrain setup --template team` in a folder set to another brain now stops before it changes anything and asks you to name the brain with `--brain`.
- `gbrain skills follow-dir` and `share` with `--brain host` no longer ask the server of the folder's brain.
