---
kind: fix
---
Gmail sync now stores answers written below or between quoted lines, the text after an inline attachment, and messages longer than 8,000 characters. Earlier versions dropped that text. Email pages that are already in the brain are not repaired by this version: a page gets its full text when its thread changes, for example when a new message arrives. A thread's messages share 500,000 bytes, and a message that is still cut ends with [truncated]. Longer pages mean slightly more text to embed and extract from for new mail.
