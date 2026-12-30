---
kind: fix
---
When a local (PGLite) brain that gbrain opened before is no longer at its path, for example on a drive that is not mounted, commands and a plain `gbrain init` now stop and say so instead of building an empty brain there. Mount or move it back. To build a new empty one on purpose, run `gbrain init --pglite`.
