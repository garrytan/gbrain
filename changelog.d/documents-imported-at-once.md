---
important: data-loss
---
**Two imports of documents at the same time no longer let one folder replace the other folder's document later.**

### Fixed
- **`gbrain import <folder> --convert-documents`, run for two folders at once.** When both held a document with the same name, the import that came second was refused, as it should be, but GBrain had already noted its folder as the document's own. Its next run then replaced the first folder's document without a word. Now that note names the exact document it was written for, and counts only while the page holds that document.

**If a document of yours was replaced this way:** `gbrain import <first folder> --convert-documents --fresh` brings it back, or `gbrain history <slug>` lists the earlier versions and `gbrain revert <slug> <version> --force` restores one.

Contributed by @DaCal90.
