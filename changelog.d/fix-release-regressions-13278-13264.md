**Keep facts about files like `CLAUDE.md` off people's pages, let a wrong Apple Contacts link be rejected again, and let an interrupted rule approval finish.**

### Fixed
- `recall`, `remember` and fact extraction read a Markdown file name without a folder (`CLAUDE.md`, `AGENTS.md`, `README.md`) as a page only when the brain has a page with that name. Otherwise the name keeps the key its facts are saved under, so it no longer answers with, or saves on, a person, company or project that shares the word. `people/alice-example.md` and `alice-example.md` still name the page (#12452).
- `gbrain dedupe --preview` lists pairs that Apple Contacts linked by itself again, as it does for Google Contacts, so `gbrain dedupe reject <id>` can undo a wrong link. Pairs linked by hand stay out of the preview.
- Running `gbrain rules approve <id>@<revision>` again after it stopped part-way finishes the rule. It was refused with `target_superseded` because the correction's own fact change was taken for somebody else's. A fact that somebody else replaced is still refused.
