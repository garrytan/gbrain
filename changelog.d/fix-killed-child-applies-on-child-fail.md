---
bump: patch
---

### Fixed

- A Minions child job killed by a timeout, the wall-clock limit or the stall sweep now applies its `on_child_fail` policy, as a child that fails normally already does. With the default `fail_parent`, its `waiting-children` parent now ends `failed` (`child job <id> failed: timeout exceeded`) instead of waking as if every child had finished. `remove_dep` detaches the child, and `continue`/`ignore` still wake the parent. The Rust store's kill tail matches. Contributed by @Barack-zero-to-one.

<!-- behavior-change: killed_child_on_child_fail -->
