---
kind: fix
---
Attached reference libraries with 200 or more passages no longer add pages to answers when the question's words may stand together there by chance. The agent gets a library_maybe_related notice instead, once per session. Name the library in the question (libraries: ["<slug>"], or --libraries on the command line) to always see its best passages.
