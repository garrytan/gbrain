**A database-only folder keeps its pages however `gbrain.yml` spells it.**

### Fixed
- A managed sync no longer deletes the pages of a `storage.db_only` folder whose name has a space, `&`, an accent or another character that page names leave out, or that `gbrain.yml` writes with `./` or `/` in front. When the files of such a folder left Git, sync deleted its pages and reported only `synced`. Pages deleted that way can be restored until the purge.
- `gbrain git commit-push --untrack` accepts the files in such a folder too, without a second spelling in `gbrain.yml`.
- The same spellings now work in `db_tracked` and `keep_db`, and everywhere else gbrain reads the storage section, quoted names included. `notes//x/` and `notes/./x/` count as `notes/x/`. A folder named only in characters that page names leave out, such as `notes/★/`, still isn't covered: rename it.
- One folder listed in both `db_tracked` and `db_only` is refused in any spelling. Before, only the same spelling was refused.
- `.gitignore` also gets the name gbrain saves new pages of such a folder under (`meeting-notes/` for `Meeting Notes/`).
- After a sync, gbrain now checks with Git that each folder on disk with pages of a `db_only` folder is ignored and has no files in Git, and tells you when that isn't so. It changes nothing by itself.

<!-- behavior-change: db_only_folder_spellings -->
