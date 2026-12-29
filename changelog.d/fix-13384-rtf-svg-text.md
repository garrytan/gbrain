<!-- behavior-change: rtf_source_refused_13384 -->
**Lines in an SVG label stay separate words, and an RTF file is refused instead of saved as its source.**

### Fixed
- An SVG label drawn on two lines keeps the words apart. "Billing" above "Service" used to become "BillingService", so a search for either word missed it. This covers Mermaid diagrams with and without HTML labels, and the positioned lines that drawing programs write.
- `gbrain capture` and `gbrain append` refuse an RTF file and say how to save it in a format that can be read. They used to save its font tables and codes as the page, with "Reunión" written as `Reuni\'f3n`, and report success.
- Pages saved from such files earlier keep their text. Import the diagram again, or save the RTF document as `.docx` and capture that.
