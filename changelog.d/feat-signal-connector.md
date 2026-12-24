**gbrain saves your Signal conversations too, one page per chat and day.**

Scan one QR code from your setup page. From then on your gbrain server saves every Signal message as it arrives, yours included.

### Added
- **Signal as a source.** Direct chats and groups become pages in a source of their own, with real senders, edits, deletions, reactions and what kind of file came along. It only reads: gbrain sends nothing through Signal. ([guide](docs/guides/message-apps.md#signal))
- `messages.signal.groups joined` saves only the groups you have written in; by default all are saved.

<!-- behavior-change: signal_messages_gst7281 -->

### Outside code
- The Signal client is [signal-cli 0.14.11](https://github.com/AsamK/signal-cli). gbrain downloads it only when you link Signal, checks it against a pinned SHA-256 before unpacking it, and runs it without your database address or model keys. It needs Linux with an x86-64 processor.
- signal-cli keeps its login unencrypted in `~/.gbrain/messages/signal/login`. Leave that folder out of backups.
