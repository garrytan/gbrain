---
kind: add
---
New: gbrain serve --http can collect the owner's Signal as a linked device and save it as one page per chat and day (Linux x86-64). Nothing is downloaded or connected before the owner scans a QR code through the admin endpoints under /admin/api/v1/message-connections (docs/guides/message-apps.md#signal). All groups are saved; messages.signal.groups joined saves only those he has written in. gbrain never sends through Signal. The login lies unencrypted in ~/.gbrain/messages/signal/login; leave that folder out of backups.
