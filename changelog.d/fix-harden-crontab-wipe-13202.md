**`gbrain sources harden` no longer erases your crontab when it can't read it.**

### Fixed
- **Crontab wipe (#13202).** When `crontab -l` failed, for example on a permission error, `gbrain sources harden` took the crontab for empty and replaced all of it with its own line. It now writes nothing, leaves the crontab as it was and says why. Removing a source follows the same rule. If GBrain can't read the crontab then, it deletes its own pull script, so nothing is pulled any more, and tells you which crontab line to remove. Blank lines in your crontab are kept.
- **Two at once.** Hardening two sources at the same moment no longer drops one of the two scheduled pulls.
- **Only GBrain's own pull script is deleted.** Removing a source, `gbrain sources unharden` and `gbrain bootstrap uninstall` now leave a pull script that you changed, or that pulls another folder, and tell you where it is.
