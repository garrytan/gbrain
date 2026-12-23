---
important: data-loss
---
**gbrain keeps session files whose slash-command text it never read, and reads that text when you ask.**

### Fixed
- From v0.60.817.0, gbrain left out what was typed after a Claude Code slash command when it turned a session file into facts, marked the file as done, and would delete it after 30 days, the first ones on January 6, 2027. Such a file now stays until that text has been read or you let it go. A file that can't be checked stays too. Session files without such text are deleted as before (#13131).

### Added
- `gbrain sweep --read-dropped-commands` lists those files with the number of model calls and an estimate of the cost, without calling a model. With `--apply` it reads only those messages. `gbrain sweep --discard-dropped-commands --apply` lets the text go instead. Nothing is read or paid for by itself (#13131).
- `gbrain doctor` (`memory_writeback`) counts these files, says why they are kept and prints the command (#13131).

<!-- behavior-change: dropped_command_text_kept_13131 -->
