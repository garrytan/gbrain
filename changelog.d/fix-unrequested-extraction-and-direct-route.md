**Background fact recovery no longer pays for pages you never asked to extract, and a mounted Postgres brain no longer takes the host brain's direct address.**

### Fixed
- The background job that recovers lost fact extraction now recovers only pages that a write marked for extraction. On a brain without managed persistence it also picked up pages from `gbrain import`, `gbrain sync --no-extract` and syncs of more than 50 pages, and paid for one extraction per page (#13320).
