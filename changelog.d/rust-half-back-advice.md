**When `gbrain engine back` stops near its end, later commands say to run it again.**

### Fixed
- Commands and agents that asked the Rust engine's brain then were told to restart, which didn't help while `config.json` still named that brain. Now they're told to run `gbrain engine back` again, which finishes the way back. After `--discard`, somebody whose `config.json` still names the folder is told how to open either brain.

Contributed by @DaCal90.
