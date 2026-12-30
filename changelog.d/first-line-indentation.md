---
important: data-loss
---
**Saving a page keeps the indentation of its first line.**

### Fixed
- A page whose text or timeline starts with an indented code block or list keeps that indentation when gbrain saves or imports it. Before, the first line moved to the left, so the code block turned into a paragraph or the list lost a level. gbrain now removes only the blank lines before the text and the whitespace after it. Contributed by @DaCal90 (#11933) and @Masashi-Ono0611 (#11951).

**After you upgrade,** pages saved without the indentation stay as they are, and sync doesn't treat their files as edited. A page takes the indentation from its file the next time you edit that file, or at the next `gbrain sync --full`; that can embed the page's first chunk again. The file of a page you purged for good still stays out when it comes back.

<!-- behavior-change: first_line_indentation_11933 -->
