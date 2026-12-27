**Core memory and compiled context keep pages that have a name or an email address in them.**

<!-- behavior-change: context_keeps_emails_and_names -->

### Fixed
- `gbrain compile-context` left out every page whose excerpt had an email address, or the name of one particular agent. Core memory held back pages with that name and showed `[redacted email]` for addresses. That list is meant for skills you publish, so both now give your agent those pages as you wrote them.
- Passwords and keys stay out, and so does everything your own `~/.gbrain/harvest-private-patterns.txt` names. If you want pages with email addresses kept out, add a pattern for them there. Private pages, and who may read a page, work as before. Phone numbers, card numbers and social security numbers are handled as before too.
- Run `gbrain compile-context` again to get the missing pages into a file you already have. If you have many contacts, their pages can now take the place of your notes in that file, because pages about people come first. The command now says how many pages did not fit; a higher `--budget` lets more of them in.
