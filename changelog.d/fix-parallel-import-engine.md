---
bump: patch
---

**`gbrain import` and `gbrain sync` use the selected brain's own connection for parallel work.**

### Fixed
- `gbrain import --workers` and `gbrain sync` open their extra database connections with the address of the brain the command was started for. When that address isn't available, they import one file at a time over the connection they already have.
