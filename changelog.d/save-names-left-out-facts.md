**A save now says which facts it left out because they were purged.**

<!-- behavior-change: save_names_left_out_facts -->

### Fixed
- Saving a page whose text still carries a purged fact or take left that row out and answered as if everything was saved. The receipt now has `purged_rows_left_out`: the numbers of the rows left out, never their text. When the page itself was purged earlier, it names `gbrain pages unpurge <slug> --source <id>`, which lets what was purged with the page be saved again. A fact purged on its own stays out. It applies to every page write (`put_page`, `put_pages`, `capture`, `edit_page` and the CLI commands), and also when the page didn't change otherwise.
