---
bump: patch
---
**A Minions child job killed by a timeout or the stall sweep now follows its `on_child_fail` policy.**

### Fixed

- A Minions child job killed by a timeout, the wall-clock limit or the stall sweep now applies its `on_child_fail` policy, as a child that fails normally already does. With the default `fail_parent`, its `waiting-children` parent now ends `failed` (`child job <id> failed: timeout exceeded`) instead of waking as if every child had finished. `remove_dep` detaches the child, and `continue`/`ignore` still wake the parent. Contributed by @Barack-zero-to-one.

<!-- behavior-change: killed_child_on_child_fail -->
