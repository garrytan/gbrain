**A collector can bring its own settings to `gbrain sources add`, and it can add to a page line by line, for services that hand a message over only once.**

- `gbrain sources add <id> --kind <service>` asks the service first, so a wrong key or flag makes nothing. One account has one source. The same command with other values changes only those values. While `gbrain serve` holds the brain, it makes the source.
- `addText` adds text at the end of a page under an ID that the collector wrote down before. The same ID adds it once, also after a crash. It answers when the text is in the brain, so the message may then be acknowledged. What the owner wrote on the page stays, and it isn't counted as the service's text.
- A chat that becomes private closes its page before anything is added.

### Fixed
- `gbrain sync --source <id>` works for a source that a connector fills (Google, iMessage, meetings and the others) while `gbrain serve` holds a PGLite brain. Until now it was refused as if the source had lost its checkout.

On the Rust engine the command says that such sources aren't there yet; that follows in its own change.
