---
kind: fix
---
On a Rust-engine brain, a gbrain command that saves memory, tags, links, timeline entries, takes or page deletes while another gbrain process owns the brain (gbrain jobs work, or gbrain serve) now sends the whole save to that owner instead of refusing with engine_capability_missing (reason transactions). The reply and exit code are the ones the same save gives on a PGLite brain. Dry runs still run in the command's own process. The log line about a write the owner refused is printed in the owner's log, not by the command.
