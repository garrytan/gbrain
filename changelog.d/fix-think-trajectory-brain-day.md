**`think`'s trajectory block dates each reading on its day in `brain.timezone`.**

### Fixed
- The block cut each reading to its UTC day while the rest of the prompt reads days in `brain.timezone`: in a Tokyo brain an MRR reading stated at 08:30 on 1 October reached the model as "as of 2026-09-30". Readings now render through the same rule as page dates: a day-only date as written, a timestamp on its day in the brain's zone.
