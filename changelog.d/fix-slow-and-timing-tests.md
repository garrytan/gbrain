**Two tests no longer fail when a CI machine is slow.**

### Fixed
- The BrainBench trust probes ran as one file that took up to 302 seconds in CI against a 300-second limit per file. The poisoning probes now run in their own file. All 13 tests and their checks are unchanged.
- The `gbrain doctor` golden test on a brain with content no longer compares the progress line that names whichever check is running after 5 seconds, because that depends on the machine's speed.
