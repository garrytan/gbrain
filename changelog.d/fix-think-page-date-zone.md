**`think` dates a page with a timestamp on its day in `brain.timezone`, whether search found it or it is the `--anchor` page.**

### Fixed
- Search rows carry only the UTC day of a page's date and the anchor row carried no date, so in a Tokyo brain a meeting at 08:30 on 1 October reached the model as `date="2026-09-30"` (search) or with no date (anchor). `think` now rereads each dated page's stored date before rendering, and the anchor row carries its page's date; a day-only date still renders as written.
