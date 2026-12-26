---
kind: action
---
Published-works pages now say who is speaking when a podcast transcript names its speakers. Transcripts saved earlier have no names, so a guest's words can read as the owner's, and they are not changed on their own: run gbrain sync --source <id> --full to read the feed's transcripts again, and run gbrain works attach-transcript again for files you attached. Blog posts still in a feed get back any words that were lost after a "<" on the next sync.
