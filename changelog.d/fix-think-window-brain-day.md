**`think` reads the days of a question's date window in `brain.timezone`.**

### Fixed
- A window of whole days or months kept or dropped a page dated at a time of day by its UTC day: in a Tokyo brain, "the standup on 2026-10-01" gathered the standup held at 08:30 on 2 October and dropped the one of 1 October. In such a window a timestamped page now sits on its day in `brain.timezone`, the day the prompt shows; day-only dates, bounds with a time of day and a UTC brain compare as before.
