---
important: data-loss
---
### Fixed
- **Two folders with the very same document, imported at the same time with `--convert-documents`.** The import that was refused could still replace the other folder's document later, once its own copy had changed. GBrain now looks at what each import really saved.
- **Chats without times whose answer is a timed plan with text under each item.** GBrain read the items as the speakers and left out what you had written. A chat between You and ChatGPT, or User and Assistant, keeps its messages now. A page that was set aside is read again with `gbrain extract-conversation-facts --slug <page> --force`.

**If a document of yours was replaced this way:** `gbrain import <first folder> --convert-documents --fresh` brings it back, or `gbrain history <slug>` lists the earlier versions and `gbrain revert <slug> <version> --force` restores one.

Contributed by @DaCal90.
