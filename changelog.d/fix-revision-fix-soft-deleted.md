**The fix command of `revision_required` and `revision_conflict` can read a soft-deleted page.**

### Fixed
- `gbrain restore <slug>`, `gbrain delete <slug> --purge` and `gbrain put <slug>` against a soft-deleted page are refused until they name the page's revision, and the refusal suggested reading it with `gbrain get --include-content`, which answers `page_not_found` for a soft-deleted page. The suggested command now passes `--include-deleted`, which changes nothing for a live page.
