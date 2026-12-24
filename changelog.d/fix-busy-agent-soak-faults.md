**The nightly busy-agent test no longer fails for writes that were accepted.**

### Changed
- The nightly test that plays several busy agents against one brain follows a write that was accepted but not finished yet, waits for GBrain's own Git commits before it compares, and names what is still open when that takes too long. Its known-failure entry, which expired on November 25 and matched every failure of that job, is gone (#6841).
- Two tests of writes during `gbrain sources refresh` no longer depend on how fast GBrain picks up a waiting write.
