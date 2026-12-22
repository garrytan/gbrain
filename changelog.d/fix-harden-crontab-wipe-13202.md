**`gbrain sources harden` no longer erases your crontab when it can't read it.**

### Fixed
- **Crontab wipe (#13202).** When `crontab -l` failed, for example on a permission error, `gbrain sources harden` took the crontab for empty and replaced all of it with its own line. It now writes nothing, leaves the crontab as it was and says why. Removing a source follows the same rule. If GBrain can't read the crontab, it says that the scheduled pull may still be there. Blank lines in your crontab are kept.
- **Two at once.** Hardening two sources at the same moment no longer drops one of the two scheduled pulls.
