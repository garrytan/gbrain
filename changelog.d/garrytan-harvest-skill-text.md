**The skillpack-harvest skill now tells agents what `gbrain skillpack harvest` really does.**

### Fixed
- The skill said a failed privacy check deletes the harvested files. It now says the check runs on a private copy, so a failed check leaves gbrain unchanged.
- The skill said `--overwrite-local` replaces a skill. It now says the flag only adds the files gbrain is missing, and it explains the `slug_collision` you get when a file is saved while harvest runs.
