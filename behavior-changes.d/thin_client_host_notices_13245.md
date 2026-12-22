---
kind: fix
---
On a machine connected to a remote brain (a thin client), the CLI now prints the notices the brain host sends with a result. A command that prints a `--json` object carries them under `notices`; an array or human output gets them on stderr (an `[AGENT]` block when stderr is not a terminal). A script that expected an empty stderr can see one now. `gbrain notices mute <code>` on that machine silences coaching and info notices; safety and degraded ones always show.
