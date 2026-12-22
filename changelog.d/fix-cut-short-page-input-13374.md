**A page cut short on its way into gbrain can now be refused instead of saved as if it were complete.**

### Added
- `gbrain put`, `capture`, `append` and `report` accept `--expect-bytes N` and `--expect-sha256 HEX` for text read from stdin, and the first three for `--file` too. When the text that arrived is not the text named, the command saves nothing, exits 2 with `input_mismatch`, and leaves the request ID unused, so the same command works again with the whole text. A command that passes neither flag is not protected, because a pipe closes the same way when its sender finishes and when it dies (#13374).

### Fixed
- `idempotency_conflict` on a `put_page` or `capture` tells the caller who made the first write which revision it saved, while the page is still at that revision. On the brain host it prints the command that replaces a cut page with the whole text, and that command stops if anyone has changed the page since. Two different writes under one request ID are still refused (#13374).
- `gbrain put` and `gbrain capture` refuse UTF-8 text that stops in the middle of a character, which used to be saved with a replacement character. Text in other encodings is handled as before (#13374).
- The webhook runner in the `webhook-transforms` skill passes the hash of each page it saves, and the `perplexity-research` and `research-compendium` skills save pages from a file instead of a pipe (#13374).

<!-- behavior-change: put_refuses_cut_text_13374 -->
