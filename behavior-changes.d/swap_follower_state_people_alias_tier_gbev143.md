---
kind: fix
---
The Rust engine swap plan now reads NOT READY (follower_behind) unless the shadow follower is following: a stopped follower, or a brain that needs a reseed, used to read READY while gbrain engine shadow status said stopped or needs_reseed. Malformed counts in the shadow status (below zero, not whole numbers, or a recall outside 0 to 1) now read as missing evidence instead of passing. gbrain people promote --into and gbrain people undo now keep the merged page's trust tier, body, timeline and tags, and file no lower_page trust proposal; before, they lowered an operator_curated page to agent_written.
