---
kind: action
---
From v0.60.817.0, gbrain left out what you typed after a Claude Code slash command when it turned a session file into facts, and still marked the file as done. It no longer deletes such session files after 30 days: they stay until that text has been read or you let it go, so the corpus directory can use more disk. gbrain doctor (memory_writeback) counts them. gbrain sweep --read-dropped-commands shows how many files and model calls it takes and an estimate of the cost, without calling a model; add --apply to read only those messages (paid). gbrain sweep --discard-dropped-commands --apply lets the text go without reading it. Nothing is read or paid for by itself, and session files without such text are deleted as before.
