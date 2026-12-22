**A remembered fact is filed on the page its name means, never on someone else's.**

### Fixed
- `remember` and every other fact writer follow a renamed page's old slug to the renamed page, so the fact lands in that page's Facts table and file instead of staying in the database under a slug no page has (#13121).
- A fact is never written to a page that took another page's old slug after the fact was saved, also when that page is renamed or purged later. It stays active and recallable, and `gbrain doctor` and `gbrain repair facts-rehome` list it as `old_slug_reused`.
- The maintenance cycle moves facts already saved under an old slug, or under a bare name that exactly one page now answers, onto that page and into its file. Ambiguous names stay where they are.
- `recall` with a question also finds a page's facts still saved under its old slugs.
- A remote caller that may not read a renamed page is not told its new slug, by `remember` or by `recall`.

Contributed by @DaCal90.

<!-- behavior-change: remember_follows_renamed_slug_13121 -->
