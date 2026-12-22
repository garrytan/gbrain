---
important: data-loss
---
**Renaming a page no longer loses its takes and grades.**

### Fixed

- When `gbrain sync` renames a page onto a name another live page already holds, the page's takes now move to the surviving page with their grades. Before, they stayed on the old page, disappeared from `takes_list` and the scorecard at once, and were deleted when the old page was purged 72 hours later. (#13003)
- `gbrain repair rename-identity` and the duplicate-page merge (`repair origin-twins`, `repair legacy-twins`, `repair moved-pages` and the merge sync runs on its own) keep takes the same way. (#12746)
- A take that both pages hold becomes one row with the grade either page had. If the two pages grade the same take differently, a duplicate-page merge now stops and asks for a person instead of dropping one of the grades.
- Citations, drift decisions, horizons, domains, nudges and the facts a take was consolidated from follow the take to its new page.
