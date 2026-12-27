**A take that one of two people lost can be restored, and notes you add to an email page are no longer taken for the last sender's words.**

### Fixed
- When two people held the same claim and one of the two takes was lost, `gbrain doctor` counted nothing and `gbrain repair generations --since` had nothing to restore, because the other person's take answered for it. Both now tell takes apart by who holds them, and so does `gbrain repair lost-fence-rows`. (#14574)
- Notes added to the page of an email thread are kept in their own section at the end of the page. The facts model read that section as part of the last mail and gave your words to its sender. It no longer sees it, also on a page stored in several rows. (#13306)
- On an email page with such notes, facts from your own mails were no longer recognized as yours. They are again after the thread's next sync. A page an agent has just written on is still not trusted to say who the owner is. (#13306)

Contributed by @DaCal90
