**A healthy Postgres brain is no longer reported or refused as broken because of the direct database address.**

### Fixed
- `gbrain doctor` no longer reports a healthy Postgres brain as unchecked when its direct address is only in `~/.gbrain/env`. Doctor still warns that it could not verify the address, but the brain keeps its score, and `gbrain doctor --alert --tier standard` no longer exits 18. A database that cannot be reached is still reported as unknown (#13330).
