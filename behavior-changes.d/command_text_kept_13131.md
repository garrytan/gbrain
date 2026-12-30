---
kind: fix
---
From 0.60.817.0 to 0.60.894.0 gbrain left out what you typed after a Claude Code slash command (such as /note Alice Example moved to Acme Example) when it read a session, and still marked the session file as read. Those files were deleted 30 days after the session, so some from before December 7, 2026 may already be gone. They now stay in the transcripts folder until their text has been read, whatever their age. A session file with such text that was saved while memory.auto_writeback is off stays too, until you delete it. Nothing is read again or paid for by itself. Where the conversation archive is on, it already has the same text.
