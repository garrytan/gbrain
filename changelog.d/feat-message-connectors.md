**gbrain saves your WhatsApp conversations, one page per chat and day, and your agents find them with the usual search.**

Link WhatsApp once from your setup page, by QR code or with a code typed on your phone. From then on your gbrain server
saves every message as it arrives. It keeps working after a lost connection, a restart or a full disk without losing one.
It only reads: nothing is ever sent. **It was tried with made-up chats only, never yet with a real WhatsApp account.**

### Added
- **WhatsApp as a source.** Direct chats and the groups you write in become pages in a source that only you and your own agents read. Messages that arrive while the brain can't be reached wait on disk, without a limit. A group's messages wait there until you first write in it; `messages.whatsapp.groups all` saves every group at once. ([guide](docs/guides/message-apps.md))
- **Which agent finds them:** one whose key belongs to the brain's owner. The guide has the commands, and `gbrain doctor` says so while there is no such key.
- **More than one number.** Each gets a link, a source and a state of its own (`whatsapp:work`). Contributed by @yohaiai.
- **`/admin/api/v1/message-connections`** shows whether each number works and why not, links it and turns it off. `gbrain doctor` has the same as `chat_apps`.
- The messages go only into the brain that was running when you linked. Another brain's server on the same machine leaves them alone, and its log says how to change that (`messages.brain`).
- **`scripts/move-whatsapp.ts`** takes over a login and messages from another Baileys program without linking again. With `--compare` it counts, day by day, which messages only one of two linked devices has.
- **Beside another program.** `messages.whatsapp.pages_from` keeps what gbrain collects off the pages until a time you name, so two programs never write the same day. Nothing is deleted, and `kept_back` counts what waits.
- **No loop of new connections.** When WhatsApp keeps ending the connection, the pauses grow, and after 12 tries gbrain stops, says so and looks once a day. `POST …/<id>/on` tries again at once.
- On the Rust engine WhatsApp isn't collected yet: after `gbrain engine move` no new message is saved. `gbrain doctor` says so, and the move itself doesn't yet. `gbrain engine back` starts it again.

<!-- behavior-change: whatsapp_messages_gst7281 -->

### Fixed
- An iMessage day no longer disappears from search because somebody wrote "verify you are human" or "access denied" in it. GBrain's check for scraped error pages now skips chat pages, and `gbrain doctor` no longer calls them hidden.
- After `gbrain backup restore`, a source that a collector fills stays that account's source, so collecting goes on in it instead of in a second one. Its automatic sync is off until you turn it on. A source with chats comes back readable by its owner only, so share it again if you had.

Many of the cases in which a message could have been lost, doubled or hidden were found and reported by @DaCal90.

### Outside code
- The WhatsApp client is [Baileys 7.3.0](https://github.com/WhiskeySockets/Baileys) with the packages it needs. gbrain downloads them from npm only when you link WhatsApp, checks each against a pinned SHA-512, runs no install scripts, and runs the client in a process without your database address or model keys.
