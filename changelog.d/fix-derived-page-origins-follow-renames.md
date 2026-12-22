**A page derived from a private page now follows that page across renames, labels and further origins.**

<!-- behavior-change: derived_origins_followed_7149 -->

### Fixed
- The pages a page was made from are followed the whole way: a page's `derived_from`, the page an atom was extracted from, the pages a synthesized concept was made from (in another source too), and a meeting event's meeting. It follows a page that was renamed, an origin that is private by an `access` or `confidentiality` label, and the origins of an origin. A loop is handled, and a page with more than 10,000 origins to follow is private.
- Pages that a canonical Git source keeps out of Git because of their origins follow the same rule.
- Purging a page labels the pages derived from it first, a renamed page and an atom included, also while another page further up still keeps them private, and `gbrain repair private-labels` names every page down the chain that clearing a label would open.

### Added
- `gbrain access derived` lists the pages only the owner reads because of a page they were derived from, with the way to that page and why it is private, and marks the ones this release added. It is read-only.
- `gbrain doctor` counts those pages in `derived_pages_owner_only` and names the command.

### For existing brains
- After the upgrade, more derived pages, atoms, meeting events and synthesized concepts are read only by the owner. `gbrain doctor` gives the number, and `gbrain access derived` lists them. To open a page again, check its text, then take the private page out of its `derived_from`. An atom, a meeting event or a synthesized concept opens when its source page does. `visibility: world` alone does not open any of them.
