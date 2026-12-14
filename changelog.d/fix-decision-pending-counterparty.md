**Newly extracted pending decision loops now keep the person who asked or needs an answer.**

### Fixed
- Newly extracted `decision_pending` loops in Gmail loop extraction now parse optional counterparty name and email fields and resolve them to existing person pages when possible, so `gbrain waiting`, `open_loops`, and entity cards group and display them alongside other open loops instead of placing them under No counterparty. Existing open and closed loops stay untouched with no backfill or migration. Contributed by @Masashi-Ono0611 (#11823) and @anoopkansupada (#11819).
