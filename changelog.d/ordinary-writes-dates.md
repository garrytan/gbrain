**Your own agent can finish ordinary changes on private pages, and deadlines, take dates and rejected duplicates stay right.**

### Fixed

- Your own agent can now add or remove a tag or a link, add a timeline line, add, update, resolve or replace a take, and close a loop on a private page. Those calls were refused, although the same agent could rewrite the whole page. Everyone else is refused as before. (#14840) Contributed by @Kkkkkuro.
- A take that says "by 2027-03-15" gets that day as its deadline, and "before 2027-03-15" the day before. Before, gbrain stored the end of a year nobody had named. A date it can't read gives no deadline. `gbrain takes horizon scan` now also lists wrong deadlines that are already stored, and `--apply` corrects or removes them; deadlines you set yourself stay. (#14774) Contributed by @Masashi-Ono0611.
- A take saved or resolved without a date gets today's date in `brain.timezone`, not the UTC date. (#14769) Contributed by @Masashi-Ono0611.
- Two people you rejected as duplicates stay apart after one of their pages moves to another source, also when only that page has a LinkedIn, GitHub or website key. (#14775) Contributed by @Masashi-Ono0611.
- Pages that state the same link between two other pages can all be deleted for good. The second one used to fail with a database error.
- The commit of a write that keeps a frontmatter edit made in the file outside gbrain can now name that edit (`gbrain-adopted`).

<!-- behavior-change: owner_agent_ordinary_changes_14840 -->
<!-- behavior-change: take_deadlines_stated_day_14774 -->
<!-- behavior-change: take_default_day_timezone_14769 -->
