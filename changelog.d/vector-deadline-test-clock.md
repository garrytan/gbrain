**The test for the skill resolver's vector deadline no longer depends on how fast the machine is.**

### Fixed

- "A deadline ends the vector wait early enough for the word matcher to answer" runs on a controlled clock: the wait still ends on the resolver's own timer and the machine still stalls 60 ms as it ends, but a slow CI machine can no longer add time of its own.
