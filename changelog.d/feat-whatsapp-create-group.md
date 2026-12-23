**gbrain creates a WhatsApp group when you tell it to.**

### Added
- **`gbrain messages group whatsapp --name … --member … --id …`** creates one group with exactly these people and writes nothing in it. The same `--id` never creates a second one. If WhatsApp doesn't confirm the group, the result stays `unknown` and gbrain doesn't try again. ([guide](docs/guides/message-apps.md))
- `scripts/move-whatsapp.ts --sent` also takes over the groups the other program created.

### Changed
- When WhatsApp knows a phone number under another one, gbrain sends nothing and names it, instead of sending there. The same goes for a new group.
