**On a Rust brain, the lookup for a page stored under another spelling of its name is now a typed engine call that the Rust engine serves.**

### Fixed
- When no page answers the exact name a caller asks for, gbrain looks for a page stored under another spelling of the same name (other capitals, or an accent stored in decomposed form). On a Rust brain that lookup was refused, so the read answered as if no such page existed. The Rust engine now serves the stored-spelling scan. A page that a seed stored with capitals only can still be missed on Rust.
