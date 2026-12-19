---
kind: fix
---
Open threads now keep the speaker of the saved fact behind them. A commitment the assistant stated shows as "(assistant said) ..." under Open threads in context packs, under Thread updates in delta and in gbrain entity output, as the same fact already does under Entity facts and Hot memory, instead of reading as the person's own commitment. Open thread entries built from a fact in entity and context_pack results also carry its attributed_to (user, assistant or other). Threads with no recorded speaker read as before.
