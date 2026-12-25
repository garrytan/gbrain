---
kind: fix
---
`restore_page` and `gbrain restore` keep the page's trust tier and origin: they no longer lower a page to the caller's tier, stamp `trust_tier` in its file or file a `lower_page` item. A page brought back after its deletion was committed stays at the next `gbrain sync` even if its file isn't committed yet. `gbrain pages kept restore <id> --json` returns `left_in_copy` with the count of what didn't come back, when anything didn't.
