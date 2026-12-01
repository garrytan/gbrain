**Tests no longer fail on the first day of a month or year.**

### Fixed
- The claim-conflict tests in the learning ledger and learned keep and undo suites pin their two monthly claims to one fixed day, so a claim from yesterday no longer lands in last month's bucket on the 1st (gbrain treats a monthly figure for November and one for December as two months, not a conflict, and still does).
- The household gift-year test reads the year in the brain's own timezone, as household_add does, so it passes in the hours when the UTC year has turned and the owner's has not.
