---
important: data-loss
---
**Imported documents keep their spreadsheet dates and percentages, decimal-comma amounts, SmartArt text and localized Word headings.**

<!-- behavior-change: document_values_and_headings_13162 -->

### Fixed
- Excel date, time, duration and percentage cells are stored as `2026-03-17`, `2026-03-17 14:30`, `26:15` and `25%` instead of raw numbers such as `46098`, in both the 1900 and the 1904 date system. Plain numbers stay as stored. Reported by @DaCal90 (#13162).
- A `.csv` file with `;` between fields is no longer split on its decimal commas, so `Widget A;12,50;2,50` keeps three cells. A `sep=` first line is honored and left out of the table.
- PowerPoint SmartArt text is imported as a nested list. A diagram that cannot be read marks the note as truncated.
- Word headings are recognized by style name, outline level or parent style, so documents written in a non-English Word keep their sections.

To correct a note imported earlier, import the original file again with `gbrain import <file>`.
