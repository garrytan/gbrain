**Two tests no longer fail on a slow machine.**

### Fixed
- The iMessage tests on Postgres were cut off at their three-minute limit on a slow test machine. They are now two files, and the longer one reads the three sources side by side. The reads themselves are as fast as in 0.60.893.0.
- The test of private notes through a server connection waited only as long as the prompt hook does, so a loaded machine could answer too late. It now waits for the answer; the hook's own limits stay the same.
