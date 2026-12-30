**gbrain now decides once, when it saves a chat, which words with the shape of an email address are logins, and goes by that record from then on.**

### Fixed
- An address in a saved chat is redacted or readable by the record alone, also after the tool shortened the chat. Before, gbrain could work it out anew from what was left. A chat saved by an earlier version gets the record the next time gbrain saves it, if its file still has everything.
- In chats that were shortened before the upgrade, a login stays redacted in more cases: its page was edited or removed, its day was never saved, or the message that repeats it has grown since.
- Three more ways to write down a password are recognized: under a heading `Password`, piped into `sudo -S`, and followed by `(the new password)`.

Nothing is read or saved again because of this update. Contributed by @DaCal90.
