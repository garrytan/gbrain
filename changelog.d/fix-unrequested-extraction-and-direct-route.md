**Background fact recovery no longer pays for pages you never asked to extract, and a mounted Postgres brain no longer takes the host brain's direct address.**

### Fixed
- The background job that recovers lost fact extraction now recovers only pages that a write marked for extraction. On a brain without managed persistence it also picked up pages from `gbrain import`, `gbrain sync --no-extract` and syncs of more than 50 pages, and paid for one extraction per page (#13320).
- `gbrain doctor` no longer reports a healthy Postgres brain as unchecked when its direct address is only in `~/.gbrain/env`. Doctor still warns that it could not verify the address, but the brain keeps its score, and `gbrain doctor --alert --tier standard` no longer exits 18. A database that cannot be reached is still reported as unknown (#13330).
