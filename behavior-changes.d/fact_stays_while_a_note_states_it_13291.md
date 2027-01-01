---
kind: fix
---
A fact that several notes or conversations state now stays when the note it was first read from is deleted, purged or cleaned up after 72 hours: it passes to a note that still states it. gbrain delete --purge therefore removes only what the purged note alone states; gbrain forget <id> --purge removes a fact wherever it is stated. Notes read before this update count as a second place for a fact once they are read again.
