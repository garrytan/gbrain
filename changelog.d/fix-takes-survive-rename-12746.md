---
important: data-loss
---
**Renaming a page no longer loses its takes and grades.**

### Fixed

- When `gbrain sync` renames a page onto a name another live page already holds, the page's takes now move to the surviving page with their grades. Before, they stayed on the old page, disappeared from `takes_list` and the scorecard at once, and were deleted when the old page was purged 72 hours later. (#13003)
- `gbrain repair rename-identity` and the duplicate-page merge (`repair origin-twins`, `repair legacy-twins`, `repair moved-pages` and the merge sync runs on its own) keep takes the same way. (#12746)
- A take that both pages hold becomes one row with the grade either page had. If the two pages grade the same take differently, a duplicate-page merge now stops and asks for a person instead of dropping one of the grades.
- A claim restated for another date, at another weight or from another source counts as a different take. Both stay, each with its own grade.
- A moved take that isn't in the new page's takes section is numbered from #100001, so a take you add by hand can't end up with its grade. Takes added to that page later continue from there, and `gbrain takes <slug>` says so under the list.
- Citations, drift decisions, horizons, domains, nudges and the facts a take was consolidated from follow the take to its new page.
