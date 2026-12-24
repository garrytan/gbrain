**gbrain saves your WhatsApp conversations, one page per chat and day, and sends a message when you tell it to.**

Link WhatsApp once from your setup page, by QR code or with a code typed on your phone. From then on your gbrain server
saves every message as it arrives. It keeps working after a lost connection, a restart or a full disk without losing one.

### Added
- **WhatsApp as a source.** Direct chats and the groups you write in become pages in a source of their own. Messages that arrive while the brain can't be reached wait on disk, without a limit. A group's messages wait there until you first write in it; `messages.whatsapp.groups all` saves every group at once. ([guide](docs/guides/message-apps.md))
- **`gbrain messages send whatsapp`** sends one text, exactly as written, and never twice for one `--id`. Its help tells agents to get your approval of the exact text and recipient first. **`gbrain messages show whatsapp`** says whether it was sent, delivered and read. gbrain sends nothing by itself, and no remote client can send. If WhatsApp knows the number under another one, nothing is sent and the result names it.
- **`gbrain messages group whatsapp`** creates one group with exactly the people you name and writes nothing in it, never twice for one `--id`.
- **`/admin/api/v1/message-connections`** shows whether each app works and why not, links it and turns it off.
- The messages go only into the brain that was running when you linked. Another brain's server on the same machine leaves them alone, and its log says how to change that (`messages.brain`).
- **`scripts/move-whatsapp.ts`** takes over a login, messages, and the record of sent ones and created groups from another Baileys program without linking again.

<!-- behavior-change: whatsapp_messages_gst7281 -->

### Fixed
- An iMessage day no longer disappears from search because somebody wrote "verify you are human" or "access denied" in it. GBrain's check for scraped error pages now skips chat pages.

### Outside code
- The WhatsApp client is [Baileys 7.3.0](https://github.com/WhiskeySockets/Baileys) with the packages it needs. gbrain downloads them from npm only when you link WhatsApp, checks each against a pinned SHA-512, runs no install scripts, and runs the client in a process without your database address or model keys.
