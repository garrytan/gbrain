---
important: data-loss
---
**Imported documents keep their spreadsheet dates and percentages, SmartArt text and localized Word headings.**

<!-- behavior-change: document_values_and_headings_13162 -->

### Fixed
- Excel date, time, duration and percentage cells are stored as `2026-03-17`, `2026-03-17 14:30`, `26:15` and `25%` instead of raw numbers such as `46098`, in both the 1900 and the 1904 date system. Plain numbers stay as stored, and so do numbers whose format has a condition such as `[>100]` or a shape GBrain does not recognize. Reported by @DaCal90 (#13162).
- PowerPoint SmartArt text is imported as a nested list. A diagram that cannot be read marks the note as truncated.
- Word headings are recognized by style name, outline level or parent style, so documents written in a non-English Word keep their sections.

If styles or SmartArt data are damaged, unsupported or too large, the content is imported as before and the note is marked as truncated.

To correct a note imported earlier, import the original again the way you did the first time: `gbrain import <file>` with the same path, or `gbrain import <dir> --convert-documents` with the same folder. Repeat `--slug` if you used it.
