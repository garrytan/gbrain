**Ordinary email addresses in a saved chat stay readable after the tool has shortened its chat file.**

### Fixed
- When a chat file had lost messages, 0.60.892.0 could hide every address in that chat, new messages included. Losing a message such as "Can somebody reset the password of alice@acme-example.test?" was enough, and on a day that an earlier version had saved, losing any message was. Now an address is hidden only when the lost message really gave a login away.
- Days that 0.60.892.0 saved that way come right as long as the chat file still has the text. Recent days do so by themselves the next time gbrain saves the chat. For older ones, run `gbrain transcripts archive backfill --from <day>`. One run does 30 days and says how many are left.
- A login that gbrain hid stays hidden in later messages, also when an older version saved the chat in between.

### Known limits
- If the chat lost a message that did give a login away, and 0.60.890.0 or earlier saved it, gbrain can't tell which address was the login. It still redacts all addresses in what it adds to that chat, except those the chat's pages already show. The tool's own chat file still has them.
- If gbrain can't know what the chat lost (it began before its first saved day, or more than two days in a row between saved ones were never archived), a saved message that already shows a redacted address keeps it. New messages stay readable.
- In rare cases a login in a shortened chat can still show on a later day.
