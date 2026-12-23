**Saving a page now builds its timeline text the same way `get_timeline` does.**

### Fixed

- `put_page`, `edit_page`, sync and `gbrain repair timeline` choose the stored timeline entries they add to a page's text with the same rule `get_timeline` uses. An entry they leave out stays stored as it was, also when timeline extraction runs later.

### Known issues

- **Known issue (#13687, as in earlier releases):** If two stored timeline entries of a page have the same date and source, and text that differs only by spacing, saving the page can keep one and delete the other for good. If their details differ, the deleted detail is lost, and the save doesn't report it. This release does not fix it. A fix is planned by December 26, 2026.
