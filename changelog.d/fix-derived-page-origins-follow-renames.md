**A page derived from a private page now follows that page across renames, labels and further origins.**

<!-- behavior-change: derived_origins_followed_7149 -->

### Fixed
- `derived_from` is followed the whole way. It follows a page that was renamed, an origin that is private by an `access` or `confidentiality` label, and the origins of an origin (another derived page, an atom, a meeting event, a synthesized concept). A loop is handled, and a page with more than 10,000 origins to follow is private.
- Pages that a canonical Git source keeps out of Git because of their origins follow the same rule.
- Purging a renamed page labels the pages derived from it first, and `gbrain repair private-labels` names every page down the chain that clearing a label would open.

### Added
- `gbrain access derived` lists the pages only the owner reads because of a page they were derived from, with the way to that page and why it is private. It is read-only.

### For existing brains
- After the upgrade, more derived pages are read only by the owner. List them with `gbrain access derived`. To open one again, check its text, then take the private page out of its `derived_from`. `visibility: world` alone does not open it.
