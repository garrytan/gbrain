**On the opt-in rust-next engine, saving goes on by itself after the disk was full, and an older program leaves a newer brain alone.**

### Fixed
- After a full disk, nothing could be saved until somebody restarted the engine by hand. It now starts itself again once there is room, and until then says that the disk is full. Nothing that was confirmed was lost, before or now.
- While the disk is full, no model is paid for embeddings that couldn't be kept.
- A program that is older than the brain's files says that a newer version of GBrain wrote them, instead of naming a format number or a field it doesn't know.

<!-- public-surface: no-behavior-change: only a brain whose config names the opt-in rust-next engine is touched -->
