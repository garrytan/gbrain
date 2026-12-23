---
surface: config-key
name: search.cross_modal.llm_intent
replacement: gbrain query "<what it shows>" --cross-modal image
owner: garrytan
remove_after: 2027-01-20
---
search.cross_modal.llm_intent let a model decide whether a question was about pictures. Search no longer decides that, so the setting is ignored from this release on: gbrain says so once and searches as if it were unset, and gbrain config set on it writes nothing and succeeds. To search pictures, pass --cross-modal image (cross_modal over MCP). If you do nothing, your searches cover text only, as they do by default. After the date above the name itself goes too.
