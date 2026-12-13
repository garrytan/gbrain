**Takes scorecards now skip retired rows, deleted pages and archived sources.**

### Fixed
- The scorecard and calibration curve use the same active non-fact rows as the forecast journal. Restoring a page or source brings its active rows back into the report.
- `gbrain takes scorecard --source-id` now filters the summary as well as the groups. Grouped reports also respect the summary's holder and page access rules.
