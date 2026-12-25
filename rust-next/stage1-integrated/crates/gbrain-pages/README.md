# gbrain-pages

Reads a page's file into the rows of the store: its fields, text, facts, takes, timeline, links, and the passages that search looks through. A save, a commit from outside and a rebuild all go through it, so it asks neither what time it is nor what else there is. Opt-in and not used by anything yet.

**It reads files as today's GBrain does.** `tests/today.json` holds made-up pages and what GBrain gets from them, recorded by `tests/record-today.ts`. `tests/today.rs` compares this reader with that, and `test/rust-pages-reader.test.ts` fails when GBrain starts to read one of them in another way.

**How far a page is trusted** comes from its fields, by the same rules as today, and for a single claim from the note at the end of its `context` (`origin: agent`). Both can only lower it.

**What somebody withdrew** is in files under `.gbrain/withdrawals/`, one for each claim, with a hash and not the words. Today's GBrain writes and reads the same ones; both are tested with `test/fixtures/withdrawal-files/examples.json`.

**What it does in its own way** (`tests/own.rs`):
- A link's kind comes only from a table or a field. Nothing is guessed from the words around a link, and a bare path in the text is no link.
- Every facts table of a page counts. A row that can't be read is reported and left out, and the other rows stay.
- Private rows, and tables that can't be read, are in no passage and no link.
- A file whose `visibility` is anything but `private` or `world` isn't read, nor one that has it twice or whose fields have no end. It's reported, because reading it could open the page.
- The path names the page, whatever `slug:` says.
- Dates in the fields stay as they were written.

YAML is read by `saphyr-parser`, pinned to one version. Only for reading: whoever changes a field keeps the bytes of the other lines.
