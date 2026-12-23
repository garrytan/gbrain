---
kind: default
---
GBrain saves what you give it, so don't put passwords in it. Chats, the conversation archive, chat connectors, call imports, captured sessions, profile imports, storage cards and reasons for a change are now saved as they were given; nothing is scanned or redacted while saving. A password in a new chat is readable by everyone who can read that page and by the models that read it. To hide credentials while saving, as before, run gbrain config set secrets.on_write redact on the machine that holds the brain; if you had already set it, chats and imports stay redacted. Your own patterns in ~/.gbrain/harvest-private-patterns.txt still apply. Pages already saved don't change, and what they hide stays hidden. The check before a Git push works as before.
