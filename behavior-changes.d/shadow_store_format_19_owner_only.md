---
kind: fix
---
With the Rust shadow engine on, a shadow store this build seeds or writes to now carries store format 19, so an older gbrain build refuses it instead of reading it without its owner-only marks. Upgrading needs nothing. The store moves to format 19 on its next writable open. Going back to an older build needs gbrain engine shadow reseed. Every shadow evidence count starts over with this build. Native Rust brains keep store format 7.
