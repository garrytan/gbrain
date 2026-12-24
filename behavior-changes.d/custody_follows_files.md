---
kind: default
---
On a machine with encrypted credentials, the maintenance pass now encrypts a key file again when it changed, and uploads the encrypted backup when storage is set up. It only reads files that the owner stored with --source and never changes them. Stop the uploads with gbrain custody auto-backup off. See docs/guides/credential-custody.md.
