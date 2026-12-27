**Several agents can add to one page at the same moment without colliding.**

<!-- behavior-change: edit_page_section_add_without_revision -->

### Added
- `edit_page` with `section` and `mode` `append` or `prepend` no longer needs `expected_revision`. The text goes under the named heading of the page as it is, so agents that add at the same moment, to different sections or the same one, all keep their text. This also works on large pages.
- Such a call needs a `request_id`, so a retry adds the text once, and a `source_id` when the connection reads several sources. A missing heading is refused with a list of the page's headings, unless `create_if_missing` is true.
- Unchanged: `edits`, `section.mode: "replace"` and `section.occurrence` still need `expected_revision`.
