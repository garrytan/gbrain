**`gbrain sources harden` no longer erases your crontab when it can't read it.**

### Fixed
- **Crontab wipe (#13202).** When `crontab -l` failed, for example on a permission error, `gbrain sources harden` took the crontab for empty and replaced all of it with its own line. It now writes nothing, leaves the crontab as it was and says why. It also keeps the blank lines in your crontab.
- **Edited lines.** If you changed the crontab line of a source's scheduled pull, for example to add your own command or another time, `gbrain sources harden` used to replace it. It now leaves the line alone, gives its number, says what you can do, and adds no second one. The same goes for a line of another brain that has a source with the same id. A line that has neither GBrain's comment nor the full path of the pull script is still not recognized, and a changed interval alone, such as `*/10`, is still set back.
- **Two at once.** Hardening two sources at the same moment no longer drops one of the two scheduled pulls, even when they belong to two brains of the same user. This needs a writable home folder for your system account; without one, `gbrain sources harden` schedules nothing and says so.
