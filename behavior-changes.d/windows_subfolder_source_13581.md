---
kind: fix
---
On Windows, a gbrain command run in a subfolder of a source now uses that source, as on Linux and macOS. A subfolder of an archived source is refused. A source whose folder is / now also covers the folders below it, on Linux and macOS too. Before, only the source's top folder counted, and a page saved from a subfolder went to the source default without a warning. Those pages are still there: see them with gbrain list --source default.
