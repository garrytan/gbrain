---
kind: default
---
The nightly cleanup still erases a deleted page after 72 hours, but now keeps a copy first that only you can see, and it no longer erases archived sources. List the copies with gbrain pages kept, bring a page back with gbrain pages kept restore <id>, and delete a copy for good with gbrain pages kept erase <id>. If you counted on deleted text being gone after 72 hours, use gbrain delete <slug> --purge for a page and gbrain sources purge <id> for an archived source: a purge you order keeps no copy and removes older ones.
