---
important: data-loss
---
**Renaming a page no longer loses its takes and grades.**

### Fixed

- When `gbrain sync` renames a page onto a name another live page already holds, the page's takes now move to the surviving page with their grades. Before, they stayed on the old page, disappeared from `takes_list` and the scorecard at once, and were deleted when the old page was purged 72 hours later. (#13003)
- `gbrain repair rename-identity` and the duplicate-page merge (`repair origin-twins`, `repair legacy-twins`, `repair moved-pages` and the merge sync runs on its own) keep takes the same way. (#12746)
- The surviving page's own takes are never changed, removed or combined with a moved one. If both pages held the same take, both rows stay, each with its own grade. Sync and the repair name the two rows and give the command that removes one. While both are graded, that take counts twice in the scorecard.
- When a renamed file's text replaces the text of a page that had takes of its own, those takes stay with their grades. Before, the next `gbrain extract takes` wrote the file's rows over them. A row in the file that has the number of such a take isn't stored until you give it a free number. `gbrain takes rebuild <slug>` and `gbrain doctor` name the row and a free number.
- An ungraded copy of a take the surviving page's section lists, with nothing recorded against it, still goes with the old page, as before.
- A moved take that isn't in the new page's takes section is numbered from #100001, so a take you add by hand can't end up with its grade. Takes added to that page later continue from there, and `gbrain takes <slug>` says so under the list.
- Citations, drift decisions, horizons, domains, nudges and the facts a take was consolidated from follow the take to its new page. A take that was replaced still names the take that replaced it.
- Saving a page without its takes section and restoring the section later no longer deletes takes that were never in it.

### Added

- `gbrain takes remove` on the brain host can now remove one of two rows that state the same take, even when it is graded or stored only in the database. It refuses to remove the only grade.
