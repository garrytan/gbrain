---
kind: fix
---
gbrain embed, reindex, book-mirror, jobs submit and doctor --remediate now obey --max-cost-usd <usd>, as they do --max-usd. They used to ignore it, so with --yes the run had no limit. features --auto-fix and decide enable now take it too. A value that is not an amount above 0 is refused before anything is sent; off counts as no limit given. gbrain skillopt --all --max-usd off still lifts the cap of each skill, but the ceiling of the whole run (--brain-wide-max-cost-usd, 10 USD unless set) now also holds for the first skill.
