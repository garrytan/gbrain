---
kind: add
---
New: gbrain imessage-attachment returns the text of one iMessage attachment (an image or a PDF) that you or your agent ask for by id, read on your own Mac by GBrain Helper. Nothing changes until you turn it on: update the helper with apple/helper/scripts/install.sh, then run gbrain-apple-helper attachments-setup --token <name> at the Mac. Attachments are never imported, a token that reads messages does not get them by itself, no other machine can ask for them, and no new macOS permission is needed. The text is marked as a stranger's, in the JSON and in front of the text. gbrain-apple-helper attachments-setup --off turns it off. The same helper update also lists chats and opens long chats faster.
