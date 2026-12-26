---
kind: fix
---
A Minions child job killed by a timeout, the wall-clock limit or the stall sweep now applies its on_child_fail policy, the same way a child that fails normally does. With the default fail_parent, its waiting-children parent now ends failed ("child job <id> failed: timeout exceeded") instead of waking and running as if every child had finished. A child submitted with remove_dep is detached from its parent, and continue or ignore still wake the parent. Jobs already finished are not changed.
