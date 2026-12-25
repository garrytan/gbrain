**Meeting timelines no longer fail on every run when a person in a meeting also has a page in an archived source.**

### Fixed
- With `link_resolution.cross_source` on, `extract-timeline-from-meetings` could pick a person's page in an archived source, fail with "The maintenance source is not active" on every run, and leave the active page without its timeline row. Archived sources no longer supply names, meetings or attendees, so the active page gets the row and the job finishes. (#11441, contributed by @salmad and @Masashi-Ono0611)
- The mention pass, `extract links --by-mention` (also with `--rebuild`) and `--ner` leave archived sources alone. Links that start or end in one stay as they are, so restoring the source brings it back with its links. The next pass moves a mention of an archived source's page to the active page with the same name.
- `gbrain doctor` names both sources of a stale mention link that crosses sources, and suggests the rebuild command for it. Its earlier `gbrain unlink` suggestion could remove the good link with the same page names.
