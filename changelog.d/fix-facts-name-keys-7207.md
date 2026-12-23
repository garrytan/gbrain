**A fact stays with the name it was saved for, also when another name looks like it.**

<!-- behavior-change: fact_name_keys_gst7207 -->

### Fixed
- A fact saved for `dana-example.md` no longer ends up on the page of "Dana Example, MD", and facts about `C++` and `C#` no longer end up on a page called "C". It doesn't matter whether that page was there first or is added later.
- `remember` no longer saves a fact on an unrelated page, such as a meeting, only because its address resembles the name. It saves nothing, lists the pages it could mean and shows how to save on each one.
- When facts are saved automatically and the name fits more than one page, the fact is kept without choosing a page.
- A fact saved for a page's own file, such as `alice-example.md`, also shows on that page once the page exists.
- When two pages fit a file name, `remember` refuses and lists both, also for names with letters such as `東京-example.md`. Those were saved without saying so and showed on neither page.
- A fact you withdrew or purged stays gone, also when it is saved again under the new way of keeping names.
- Everything a name found before is still found by that name.
- Facts that already ended up on a wrong page before this release are not moved back. Withdraw one with `gbrain forget <id>` and save it again for the right name.
- A name with a folder in front, such as `projects/C++`, is a page address and works as before: it means the page `projects/c`.
- `Example+` and "Example" are two names now, so a fact saved for `Example+` no longer counts as one about the page "Example". If that page is private, the fact is no longer hidden with it: others can see it unless it is saved as private. A `+` inside a name, as in `R+D Lab`, still reads as `&`.
- File names with accents, underscores or extra dots, such as `my_notes.md`, are saved as before.
- **Known limit:** `gbrain recall "C++"` and `gbrain recall "C#"` still show older facts about "C" too, because all three were stored under the same key. New facts stay apart.
