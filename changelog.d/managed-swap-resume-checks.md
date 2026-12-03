**A resumed engine swap of a managed brain now checks its approval again instead of trusting an old record.**

### Fixed
- Approving the managed plan for a stopped run (`gbrain engine swap --to rust --resume --expect <hash>`) wrote the approval before the resume's checks ran, and kept the old plan hash. A refused approval now leaves the run unapproved. The record names the plan hash and the managed losses it was approved for, a later bare `--resume` asks for approval again when those losses changed, and `--status` shows the approved plan.

### Blast radius
- A managed run recorded by an earlier build whose plan hash is not the current plan's asks for approval once more on `--resume`. An unmanaged run resumes exactly as before.
