---
kind: fix
---
On a PGLite brain, captures sent to /ingest now become pages right after gbrain serve --http accepts them. Captures accepted earlier that never became pages are written when it starts; one whose page was changed or deleted since is saved next to it as <slug>-capture-<date>-<job>. They used to stay in the queue, and after 50 every new one was refused. Writing the page calls no model. As with any saved page, facts and embeddings can then be made with the models you set up, within the same limits; gbrain config set facts.extraction_enabled false turns the facts off. Postgres brains are unchanged: their job worker already ran them.
