---
important: data-loss
---
**Turning Git on for a repository now commits every page saved while it was off, also those of another source in the same repository.**

<!-- behavior-change: git_catch_up_every_source_14194 -->

### Fixed
- Two sources can live in folders of one repository, and the Git setting covers both. `gbrain sources writer git-durability <source> --enable` caught up only the source you named: the other one's earlier pages stayed on this computer, and running the command for it answered "nothing to apply". Both are now committed (#14194).
- A `forget`, or another write that changes several pages, made while Git was off is now committed too.
- If an earlier release left pages behind like this, the running `gbrain serve` commits them after the upgrade, without a command. It does so only in repositories where Git is turned on.
- The command no longer offers a page again that it has already committed.
- One page whose file you edited by hand no longer stops the other pages of the same write from being committed. Your edited file stays as it is and isn't committed; `gbrain doctor` names it after a few hours with the command that commits it.

Contributed by @DaCal90
