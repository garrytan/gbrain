**A remembered fact goes to the page its name means, and never to someone else's.**

### Fixed
- `remember` under a renamed page's old name files the fact on that page and in its file, as long as no other page ever had the name. Before, it stayed in the database under a name no page has (#13121).
- A fact is no longer written into the page of someone else who later took the old name. It stays active and recallable, and `gbrain repair facts-rehome` lists it as `old_slug_reused`.
- `gbrain doctor` now says how many saved facts are on no page although a page has their name now. This covers facts saved by name before the page existed. `gbrain repair facts-rehome` lists them with the page and moves them once you agree.
- `recall` also finds a page's facts saved under its old names, also when you ask a question.
- Someone who may not read a renamed page isn't told its new name.

### Known limit
- If someone else's page had the old name and was deleted for good before you upgrade, gbrain has no record of it. A new fact saved under that name then goes to the renamed page. The reply names the page, so you can `forget` the fact and save it under the right one.

Contributed by @DaCal90 and @Masashi-Ono0611.

<!-- behavior-change: remember_follows_renamed_slug_13121 -->
