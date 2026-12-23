---
kind: fix
---
Saving, syncing and rebuilding a page (`gbrain takes rebuild`) now keep a stored take that the page's takes section never listed, such as one `consolidate` promoted from your facts. Before, they could delete or overwrite it and leave its facts marked as consolidated into a missing take. When a section row has the number of such a take, that row is not stored; the save, `gbrain sync`, `gbrain takes rebuild` and the doctor check `takes_not_stored` name it with a free number, and it is stored once you give it that number and sync. `gbrain takes update`, `resolve`, `supersede` and `remove` refuse the row until then. A take you removed from the section still goes when the page's records show that the section listed it.
