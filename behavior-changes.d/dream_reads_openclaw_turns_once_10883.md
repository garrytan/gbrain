---
kind: fix
---
When compactions of one OpenClaw session overlap, Dream now reads each turn once instead of reading the repeated turns again and possibly writing a second set of pages about them. It applies to compactions saved after the upgrade. Every compaction is still saved whole; to have Dream read one completely, run gbrain dream --input with its file. Pages that were already written twice stay as they are.
