---
kind: breaking
exception: data-loss
---
Upkeep no longer merges short top-level notes into another page and no longer ends facts by itself. It used to move the facts of a note such as alex onto the one page whose name starts the same way, even for a different person, and delete the note; and the consolidate step ended facts that sounded alike, so taking the newest back left no value. gbrain dream --phase consolidate now refuses: remove it from your schedule. It also stops turning facts into takes. cycle.consolidate.enabled and cycle.consolidate.cluster_threshold do nothing now. A deleted note can be brought back with gbrain restore for 72 hours; its facts stay on the page they were moved to. A fact that was ended is still saved: gbrain recall <page> --include-expired shows it, and you can save it again if it is still true. To end a fact, your agent says which one: remember with replaces. Notes, facts and takes already saved do not change.
