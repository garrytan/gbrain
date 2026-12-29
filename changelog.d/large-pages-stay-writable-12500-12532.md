**Large pages no longer lock themselves after an append or an edit, and people and companies found in a note go to the page that is live.**

### Fixed
- `append_page` and `edit_page` on a page over 1 MiB could store text that its own file does not read back to (an append ending with a newline, a deleted first or last paragraph, a `---` line before a History heading). Every later write to that page then refused with `source_changed`. These writes now store what the file reads back to, and pages already stuck this way accept writes again without a repair. A page whose file someone edited by hand still refuses, and the edit is kept (#12500).
- `extract_entities` followed an old rename away from the page that now holds the entity's name, and could bring a deleted page back as a stub. The live page at that name now wins, a rename is followed only to a live page, and a deleted page at that name stays deleted (`skipped_reason: entity_page_deleted`) (#12532).

Contributed by @DaCal90.
