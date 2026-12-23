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

To correct a note you already have, convert the original again in the way the note was made. Either way the whole note is replaced, so first copy anything you wrote into it.
- **From `gbrain import`:** run `gbrain import <file>` with the same path, repeating `--slug` if you used it, or `gbrain import <dir> --convert-documents` with the same folder.
- **From `gbrain capture --file` or an inbox drop:** run `gbrain capture --file <file> --slug <slug of the note> --force`. `gbrain import` refuses such a note or adds a second one beside it.
