---
important: data-loss
---
**Purging a page no longer takes facts of another page that had its name before.**

### Fixed
- Facts that an older version saved without filing them on a page know their page only by the name it had then. When that page was renamed and a new page took the old name, purging the new page deleted the renamed page's facts too. A purge now leaves facts alone that were saved before a page moved away from the name, and `gbrain repair purged-page-facts` no longer lists them as purged. (#13977)
