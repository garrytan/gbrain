---
kind: add
---
New: gbrain serve --http can collect the owner's WhatsApp as a linked device and save it as one page per chat and day. Nothing is downloaded or connected before the owner links his phone through the admin endpoints under /admin/api/v1/message-connections (docs/guides/message-apps.md). Groups wait until he has written in them; messages.whatsapp.groups all saves every group. gbrain sends nothing by itself: gbrain messages send whatsapp sends one text and gbrain messages group whatsapp creates one group, only from the command line on the server and never twice for one --id.
