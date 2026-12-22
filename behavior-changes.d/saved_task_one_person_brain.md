---
kind: fix
---
gbrain serve now saves the active task in its home folder only while it can confirm that the brain serves one person. On any other brain it saves nothing, and it removes a task it saved before the next time it would save one, or at the next server start. The task itself stays in the brain. After the brain's owner changes, it no longer keeps a task of the previous owner. A one-person brain keeps its saved task across server restarts.
