---
important: security
---
**The relay withholds your encrypted saved keys again, and what you said while saving was off stays out for good.**

### Fixed
- `gbrain relay serve` keeps your saved keys out of what people watching a session see, also when they are encrypted. While this computer's machine key can't be read, it looks again every two seconds. Contributed by @DaCal90.
- Text said while `memory.auto_writeback` was off is no longer sent to the model when you turn saving on again and the same session is saved in another file. This holds for Claude Code and OpenClaw sessions. Contributed by @DaCal90.
