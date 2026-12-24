**An app on your server can show your WhatsApp chats, and an agent can leave you a draft to send.**

### Added
- **`gbrain messages chats whatsapp`** and **`read`** show your chats and their messages from about the last 30 days, straight from what the server collected. ([guide](docs/guides/message-apps.md#chats-and-drafts))
- **`gbrain messages draft whatsapp`** leaves a text for you and sends nothing. `send --draft` sends it once, and only if it still has exactly the recipient and text you approved. `decline` closes it.
- **`gbrain messages cancel whatsapp`** makes an ID unusable, so a request that arrives late sends nothing.
- When nothing was sent, `code` says why in one word.

### Changed
- `gbrain messages send whatsapp` refuses a group you haven't written in, unless you created it with `gbrain messages group`.
- A message no server took within a minute counts as failed, also when the command that asked for it was killed.

<!-- behavior-change: whatsapp_chats_drafts_gst7281 -->
