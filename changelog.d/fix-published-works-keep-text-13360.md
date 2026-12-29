**Saved articles and episodes keep the text you edited and the full article you saved.**

<!-- behavior-change: published_works_keep_text_13360 -->

### Added
- `gbrain works refresh <slug> --replace-edited` takes the newer version of a page somebody edited. The edited text stays in `gbrain history <slug>`.
- `gbrain sync` on a published-works source lists the edited pages it left alone in `keptEdited`, once for each newer version, and `gbrain works import` reports such a row as skipped with `edited_page_kept`.

### Fixed
- A sync, `works add`, `works import` or `works refresh` no longer replaces words somebody wrote on a saved page. On a brain without the managed writer, the page's timeline is kept too (#13360).
- On pages an earlier gbrain saved, gbrain cannot always tell whether somebody edited the text. It then takes the newer version, keeps the earlier text in the page's history and names the page in the output (#13360).
- Text brought back with `gbrain revert` after `--replace-edited` stays (#13360).
- A feed entry with no text or only an excerpt no longer erases the saved article (#13360).
- Guests, topics and tags named in an import file are no longer dropped by the next sync (#13360).
- A video saved before its captions existed, or whose caption request failed, gets its transcript from a later sync (#13360).
- Feeds, article pages and caption files in ISO-8859-1, Windows-1252, GBK and other character sets keep their accented letters (#13360).
