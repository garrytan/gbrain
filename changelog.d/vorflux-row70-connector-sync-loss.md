**`gbrain engine swap --to rust --plan` on a managed brain now warns that connector sources do not sync on the Rust engine yet.**

### Fixed
- On a Rust brain in managed mode, `gbrain sync` of a connector source (GitHub, Google, Slack and the others) stops at its first read with `engine_capability_missing`, before it fetches anything, because the managed connector sync still reads and writes through raw SQL. The swap plan said a managed brain had no known loss. It now names this one in `managed_known_losses` and as a "known loss" line in the text plan. PGLite and Postgres brains are not affected.
