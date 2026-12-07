**A resumed engine swap of a managed brain now checks its approval again instead of trusting an old record.**

### Fixed
- Approving the managed plan for a stopped run (`gbrain engine swap --to rust --resume --expect <hash>`) wrote the approval before the resume's checks ran, and kept the old plan hash. An approval that the resume's pre-run checks refuse now leaves the run unapproved; a check the run makes later can still stop an approved run. The record stores the approved plan hash and a digest of the managed losses, a later bare `--resume` asks for approval again when that digest no longer matches, and `--status` shows the approved plan. A record from an earlier build, which has no digest, is asked again when its plan hash changed, and the refusal says the plan hash changed rather than the losses.

### Blast radius
- A managed run recorded by an earlier build whose plan hash is not the current plan's asks for approval once more on `--resume`. An unmanaged run resumes exactly as before.
