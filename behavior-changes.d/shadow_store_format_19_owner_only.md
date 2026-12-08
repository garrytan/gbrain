---
kind: fix
---
With the Rust shadow engine on, a shadow store this build seeds or writes to now carries store format 19, so an older gbrain build refuses it instead of reading it without its owner-only marks. Upgrading needs nothing. The store moves to format 19 on its next writable open. Going back to an older build: run gbrain engine shadow stop, install the older build, move store/ and seed.json out of the brain's shadow directory by hand, then run gbrain engine shadow seed and gbrain engine shadow start on the older build. The older build's reseed cannot do this for you: it refuses a format 19 store (store_unreadable). Every shadow evidence count starts over with this build. This change does not move native Rust brains.
