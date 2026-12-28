**A no to usage counts also holds for a second brain that GBrain can find, and a brain that once tried the Rust engine's shadow mode gets the right advice.**

### Fixed
- **Usage counts.** They turn on by themselves only for a first brain in `~/.gbrain`. GBrain now also notices an earlier brain in a folder of your home folder and a shell profile that names one, asks instead when the new brain goes somewhere else, and remembers an earlier install also when `XDG_STATE_HOME` was set only once. `DO_NOT_TRACK` reaches GBrain through the OpenClaw plugin, and a brain that plugin makes starts with the counts off, because nobody would see the notice there. ([telemetry](docs/guides/telemetry.md#on-a-new-install))
- **Shadow mode left on.** If your brain is PGLite or Postgres and only the shadow mode of the retired Rust engine was on, `gbrain post-upgrade`, `gbrain engine` and a restore no longer tell you to run `gbrain init --pglite`. Your brain is fine: `gbrain engine shadow stop` clears what shadow mode left. The `init` advice stays for a config that says `engine: rust`.
- **Purges.** Purging a page now also deletes the page writes that `gbrain engine shadow capture` of an older version had recorded, since they can hold its text.
- **A purged chat day whose page is there again,** because an older version saved it again, is no longer reported as gone. `gbrain transcripts archive run`, `gbrain transcripts archive status` and `gbrain doctor` say that its page is still there, and `status` prints how to read it, keep it or remove it for good (`still_there` in its `--json`). For a long day, `status` names the page you deleted, not another page of that day.

Contributed by @DaCal90
