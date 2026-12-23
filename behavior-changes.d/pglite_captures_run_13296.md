---
kind: fix
---
On a PGLite brain, captures sent to /ingest now become pages right after gbrain serve --http accepts them. Captures accepted earlier that never became pages are written when it starts; one whose page was changed or deleted since is saved next to it as <slug>-capture-<date>-<job>. They used to stay in the queue, and after 50 every new one was refused. No model is called for this. Postgres brains are unchanged: their job worker already ran them.
