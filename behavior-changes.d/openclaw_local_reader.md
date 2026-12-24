---
kind: default
---
On OpenClaw with a local (PGLite) brain, the GBrain plugin now starts `gbrain context-reader` when no gbrain server runs, so page pointers arrive from a chat's first question on. That question waits about 1.5 seconds longer, and the reader uses about 250 MB of memory until OpenClaw ends or ten minutes pass without a question. It gives the brain up to any other gbrain process that wants it. An older gbrain version on the same brain can't ask for it and may be refused after waiting 30 seconds. Postgres brains are unchanged.
