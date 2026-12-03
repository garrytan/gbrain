**A resumed engine swap of a managed brain now checks its approval and its verification again instead of trusting an old record.**

### Fixed
- Approving the managed plan for a stopped run (`gbrain engine swap --to rust --resume --expect <hash>`) wrote the approval before the resume's checks ran, and kept the old plan hash. A refused approval now leaves the run unapproved. The record names the plan hash and the managed losses it was approved for, a later bare `--resume` asks for approval again when those losses changed, and `--status` shows the approved plan.
- A run stopped after verification could switch on a newer build with the older build's verification, which may not have digested the managed-mode tables. The verification now records the seed plan it digested; a resume whose store has another plan, or whose record does not name one, verifies again behind the write fence before the switch.

### Blast radius
- A managed run recorded by an earlier build whose plan hash is not the current plan's asks for approval once more on `--resume`. A stopped `verified` run recorded by an earlier build verifies once more before its switch; if that verification fails, the run stays fenced and refused, as a first verification would.
