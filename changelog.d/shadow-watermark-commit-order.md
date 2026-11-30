**Shadow mode's coverage watermark no longer names a time past a write the shadow copy has not applied yet, and it no longer moves back.**

### Fixed
- When two writes commit in a different order than the follower applies them, the "valid through" time in `gbrain engine shadow status` now stops just before the earliest write still waiting, and it never moves to an earlier time. Before, it could name a time after a write that was still waiting, then move back. Only the displayed time changes: the swap checks read whether the watermark is valid, not its time, and that part works as before. The shadow adapter version does not change, because the code that turns Rust store answers into engine results does not change.
