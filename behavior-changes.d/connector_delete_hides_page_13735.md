---
kind: fix
---
On a brain without managed writes, a sync that finds an item deleted at its source (Google, GitHub, Slack, meetings, iMessage) hides the item's page, with its takes, timeline, tags and facts, instead of erasing it. After 72 hours the owner has a copy: gbrain pages kept. To erase it for good: gbrain delete <slug> --purge, or gbrain pages kept erase <id>.
