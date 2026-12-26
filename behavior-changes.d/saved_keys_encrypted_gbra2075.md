---
kind: default
---
Saved API keys, passwords and Google sign-ins in ~/.gbrain/credentials.json are now encrypted as soon as the recovery key of gbrain custody is confirmed. Without a confirmed recovery key nothing changes. If you confirmed one before this release, the next save encrypts them; then make a new backup with gbrain custody backup, unless storage is set up. GBrain opens the file by itself on this computer with the machine key, which is outside the .gbrain folder; in a container, keep that folder on a volume. An older GBrain refuses the encrypted file and changes nothing in it, so run gbrain creds decrypt before you go back to one. See docs/guides/credential-vault.md.
