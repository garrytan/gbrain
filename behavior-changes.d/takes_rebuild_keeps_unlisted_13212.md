---
kind: fix
---
`gbrain takes rebuild` and the takes backfill now keep a stored take that the page's takes section never listed, such as one `consolidate` promoted from your facts, and report how many they kept. Before, they deleted it and left its facts marked as consolidated into a missing take. When a section row has the number of such a take, the row is not indexed and a `TAKES_ROW_NUM_TAKEN` warning names it, so give the row another number. A take you removed from the section still goes when the page's records show that the section listed it.
