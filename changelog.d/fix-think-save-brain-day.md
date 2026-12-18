**`think --save` names and dates the synthesis page with today in `brain.timezone`, the day the model was told.**

### Fixed
- The page was named and dated with the UTC day: in Tokyo at 06:00 on the 18th the prompt said 2026-12-18 and the page was saved as `...-2026-12-17` with `date: 2026-12-17`; in Los Angeles in the evening it was dated tomorrow. Both now use the run's day in `brain.timezone`.
