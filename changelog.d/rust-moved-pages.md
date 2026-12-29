**On the opt-in Rust engine, a page you move to another source belongs to that source alone, and moving works in a copy of your brain too.**

### Changed
- `gbrain pages move` works in a copy that `gbrain engine copy` made. All that came with a page goes along: its facts, takes, links, timeline entries and older versions, also what is kept beside its file. Before, it was refused there.
- When a page leaves a source that only one person reads, it's marked private unless you add `--open`. Its older versions and the facts beside it stay private with `--open` too.

### Fixed
- After a move, the source that a page left answers `page_not_found` for it, with `include_deleted` as well, and can't restore it. A page that was deleted there can still be restored.
- A page in a source that is all the owner's (`owner_only`) isn't moved, as on the other engines.
- `gbrain engine copy` no longer stops at a table row that begins with a long number, such as a barcode. On every engine, other people's searches now find the numbered rows that such a row kept out of all their results.
- In a copy, taking out one of two similar lines, such as two timeline entries of one day with the same words, no longer takes the other's row from Postgres.

Thanks to @DaCal90 for finding these and for the first versions of the fixes.
