---
kind: add
---
edit_page can now add text under a heading without expected_revision: pass section with mode append or prepend, no occurrence, and a new request_id. Agents that add to one page at the same moment all keep their text. When a connection reads several sources, name one with source_id. Everything else in edit_page (edits, section.mode replace, section.occurrence) still needs expected_revision.
