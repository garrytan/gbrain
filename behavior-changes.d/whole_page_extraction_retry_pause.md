---
kind: fix
---
Conversation fact extraction now pauses a whole page after the same section fails on three full runs. Prior facts stay available and the page stays unfinished. Automatic runs skip it until the input or effective extraction settings change. Use doctor to see the affected pages and preview a targeted retry with extract-conversation-facts --source-id <id> --slug <slug> --retry-paused --dry-run before approving model charges.
