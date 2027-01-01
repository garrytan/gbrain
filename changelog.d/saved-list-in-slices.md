**The first sync after `gbrain serve` starts no longer holds up searches on a very large source.**

### Fixed
- The first sync after `gbrain serve` starts reads the saved list of files already compared with Git. On a very large source that held up everything else in the process, searches included, for about 0.4 seconds with 350,000 files. The list is now read a piece at a time.
- If GBrain stopped while it saved that list, an unfinished `.tmp` file stayed in `~/.gbrain/persistence/clean-probes/`. A later save now removes it.

Contributed by @DaCal90.
