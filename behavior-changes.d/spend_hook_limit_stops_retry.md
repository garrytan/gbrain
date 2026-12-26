---
kind: fix
---
Pages whose fact extraction a spending limit ended five times are read again. Up to 25 go back into the queue on their own and are paid for under the same limits; for more, gbrain doctor shows how many and what they cost, and gbrain facts retry-dead --reset spending-limit starts them. To keep them from being read, turn automatic extraction off with gbrain config set facts.extraction_enabled false.
