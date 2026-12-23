---
important: data-loss
---
**Saving a page keeps the indentation of its first line.**

### Fixed
- A page whose text or timeline starts with an indented code block or list keeps that indentation when gbrain saves or imports it. Before, the first line moved to the left, so the code block turned into a paragraph or the list lost a level. gbrain now removes only the blank lines before the text and the whitespace after it. Contributed by @DaCal90 (#11933) and @Masashi-Ono0611 (#11951).
- If someone changed only the indentation of a page's first line in its file and hadn't committed it, a save from elsewhere no longer replaces that file. The one exception is a write that takes a forgotten or purged fact out of the file.

**After you upgrade,** pages that were saved without the indentation stay as they are, and sync doesn't treat their files as edited. A page takes the indentation from its file the next time you edit that file; a very large page takes it at the next `gbrain sync --full`. Neither embeds text again that hasn't changed. The file of a page you purged for good still stays out when it comes back.
