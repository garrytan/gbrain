**On the Rust engine, a derived-link update that fails part of the way through keeps the page's old links.**

### Fixed
- On the Rust engine, a derived-link update that fails part of the way through now keeps the page's old links, also inside a caller's transaction. Before, the new links could be saved while the rest of the update was not.

### For contributors
- Some reads and statements that used raw SQL now go through named engine members, so a test that watched the SQL text now watches the member call.
