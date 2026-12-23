---
kind: fix
---
In a repository where you have turned Git on, gbrain now also commits, and pushes when the branch tracks a remote, the pages that were saved while Git was off and that an earlier release left out: those of another source in the same repository, and changes a single write (such as a forget) made to several pages. The next gbrain serve does this once, so you may see a batch of new gbrain commits after the upgrade. Repositories where Git is off, or was never turned on, are not touched. To see what is still open for a source, run gbrain sources writer git-durability <source> --enable --dry-run --json. To stop gbrain committing in a repository, run the same command with --disable before you start gbrain serve.
