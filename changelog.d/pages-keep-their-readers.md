---
important: security
---
**Pages, facts and rules that only some people may read keep those readers when they are saved, synced or corrected.**

<!-- behavior-change: limited_page_second_copy_refused -->
<!-- behavior-change: limited_page_name_holds_file -->
<!-- behavior-change: retyped_line_takes_its_fact_back -->
<!-- behavior-change: member_rule_stays_with_its_member -->

### Fixed
- An agent that saves a limited page back without naming its source no longer makes an open copy of it. The save is refused and names the source.
- A fact about somebody whose page is limited is saved private, as it already was for a private page.
- A sync no longer gives an open file the name of a page that fewer people may read. The file waits and the page stays as it is.
- A line you delete from a note and type again as private is private in the brain too.
- A correction no longer quotes a private rule in the fact it withdraws, and members on one machine see only their own receipts.

Contributed by @DaCal90.
