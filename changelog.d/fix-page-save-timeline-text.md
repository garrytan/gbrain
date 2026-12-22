**Saving a page now builds its timeline text the same way `get_timeline` does.**

### Fixed

- `put_page`, `edit_page`, sync and `gbrain repair timeline` choose the stored timeline entries they add to a page's text with the same rule `get_timeline` uses. An entry they leave out stays stored as it was, also when timeline extraction runs later.
