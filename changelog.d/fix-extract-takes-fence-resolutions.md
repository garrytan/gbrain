**On a brain without managed persistence, `gbrain takes rebuild` keeps the resolutions a takes fence records.**

### Fixed
- A takes fence records each resolved take's resolution (`resolved | quality | evidence | value | unit | by`), and a managed brain's canonical projection stores it. The unmanaged reconciler (`src/core/cycle/extract-takes.ts`, which `gbrain takes rebuild` runs, from the database or a checkout) stored only the claim columns, so after importing exported pages into a fresh database, or rebuilding the takes index, every resolved take came back unresolved and left the scorecard and calibration. It now stores the fence's resolutions as the managed projection does, and still leaves a resolution the fence does not carry as the database holds it.
