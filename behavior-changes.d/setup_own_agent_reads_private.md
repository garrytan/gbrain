---
kind: default
---
On a brain it creates for one person, `gbrain setup claude-code|codex` now names that person the owner (the login name as a member id) and ties the harness entry to them (`serve --stdio-member <owner>`), so their agent reads private pages. An existing brain is unchanged until `gbrain setup claude-code|codex --as-owner`. `--no-stdio-member` leaves the entry bound to nobody, and setup never ties where OpenClaw, Hermes or a Claude Code chat-channel plugin runs, or where the brain has other members.
