---
important: regression
---
**An agent connected through `gbrain serve` can save facts again when you typed a line of your own into the Facts table.**

### Fixed
- Since v0.60.883.0, a line you typed inside the Facts table of `memory/unattributed` made every `remember` without an entity from a connected agent fail with "Fence unparseable", while the same command worked in a terminal. `remember` with an entity and `forget` failed the same way. They work again, and your line and every other row stay as they are. A refused save changed nothing, so the fact it held is not in your brain: ask your agent to save it again. (#14179)
- When an agent sends a page with a line inside its Facts table that is not a fact, gbrain now says to move that line outside the table. Before, it named `gbrain repair fences`, which finds nothing there.

Contributed by @DaCal90.
