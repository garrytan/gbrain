---
kind: fix
---
A Markdown file with square brackets in its name or folder (Offer [final].md, [old]/note.md) is now imported like any other, as page offer-final. Before, GBrain left it out, and renaming a synced note to such a name deleted its page on the next sync. Files of this kind that were left out so far come in with the next sync that finds a change, or with gbrain sync --full; add one to sync.exclude to keep it out. Names made of link syntax, with ]( in them, stay out.
