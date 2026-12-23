**Your agent can read the text of one iMessage attachment it asks for by id, on your own Mac.**

### Added
- `gbrain imessage-attachment list|text` returns the text of one image or PDF from Messages through GBrain Helper. It is off until you run `gbrain-apple-helper attachments-setup --token <name>` at the Mac, it imports nothing, and it answers only on that Mac.
- The thread, the message and the attachment have to belong together. Links, files outside the Messages attachments folder and files still in iCloud are refused, each with its own error code.
- A sender's file is read in a separate process that can't reach your files, the network, the keychain, Contacts or other apps. `gbrain-apple-helper self-test` checks that on your Mac.
- The text is marked as a stranger's in the JSON and in front of the text. Missing or cut pages are reported as `partial`, and a page without text says `no_text`.

### Changed
- GBrain Helper lists chats, and finds the newest messages of a long chat, without reading every message.

<!-- behavior-change: imessage_attachment_text_gst7166 -->
