**The spending program an upgrade installed no longer stops calls that none of your limits covers, search included.**

### Fixed
- If you had set dollar limits, an upgrade put an example program in front of every paid model call. On a slow disk it failed, and then every paid call stopped, so search fell back to words only. GBrain now doesn't ask that program about a call none of its limits covers. The program no longer waits for the disk to flush its count, and a search goes ahead when the program is too slow to answer. A damaged count file is set aside instead of stopping everything. The first command after the upgrade replaces your copy if you never changed it; a copy you changed, and a program of your own, decide as before. A failing program's real error now reaches the log (#14665).
- A refreshed pinned question keeps an answer that stands in the opening of a long page. Lines further down that shared more words with the question could push the opening out, and the answer was lost while the question still read `fresh`. The line the current answer rests on is read again too (#13516).
- `gbrain extract links` no longer makes people work again at companies they left, after the company's page was renamed or when `until` stands only in the frontmatter. If an earlier run did that, run `gbrain extract links --source db` once more: it brings the dates back (#13723).

<!-- behavior-change: spend_example_covered_calls_only_14665 -->
