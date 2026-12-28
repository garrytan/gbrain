**The opt-in Rust engine tells a new page from the private one that had its name before.**

### Fixed
- When a private page was deleted or moved and somebody made another page under its old name, the opt-in Rust engine kept the new one private, although nobody had marked it. The new page is now as open as its file says. What the private page said stays private, also when somebody puts it back without its mark. If the deleted page said something that Git never had, a copy is kept for its owner. Nothing uses this engine by default.
