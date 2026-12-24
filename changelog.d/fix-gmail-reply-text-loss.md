---
important: data-loss
---
**Gmail sync keeps answers written below or between quoted lines, text after an inline attachment, and long messages (#13075, #13077, #13269).**

<!-- behavior-change: gmail_message_text_kept_13075 -->

### Fixed
- An answer written below the quoted message, or between its quoted lines, is stored. Before, everything under the "On ... wrote:" line was dropped, and an answer below the quote was stored as an empty message (#13075).
- A sentence such as "On page 3 the auditor wrote:" no longer counts as a reply header, so the text after it is kept.
- A message split around inline attachments keeps every piece in order. Before, only the first piece was stored (#13077).
- Messages longer than 8,000 characters are stored whole. The messages of one thread share 500,000 bytes, and each keeps about 8,000 characters or more. A message that is still cut ends with `[truncated]`, and the sync log and result count it (`messages_truncated`). Long HTML messages are no longer cut without a mark (#13269).
- A very long message no longer keeps atom extraction from the replies around it. When a thread is over the extraction limit (50,000 characters by default), each long message is read up to 8,000 characters and the page stays marked as partly read.
- Mail read through gbrain.io gets the same quote trimming and size limit.
- Mail that is already synced is not repaired by this version. When a thread changes, for example with a new message, sync reads the whole thread again and stores its full text.
