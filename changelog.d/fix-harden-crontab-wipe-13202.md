**`gbrain sources harden` no longer erases your crontab when it can't read it.**

### Fixed
- **Crontab wipe (#13202).** When `crontab -l` failed, for example on a permission error, `gbrain sources harden` took the crontab for empty and replaced all of it with its own line. It now writes nothing, leaves the crontab as it was and says why. It also keeps the blank lines in your crontab.
- **Edited lines.** If you changed the crontab line of a source's scheduled pull, for example to add your own command or another time, `gbrain sources harden` used to replace it. It now leaves the line alone, names it, tells you how to go back to GBrain's own schedule, and adds no second one.
- **Two at once.** Hardening two sources at the same moment no longer drops one of the two scheduled pulls.
