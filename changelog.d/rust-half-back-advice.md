**When `gbrain engine back` stops near its end, running it again finishes it, and later commands say so.**

### Fixed
- When GBrain pushes the notes to Git and `gbrain engine back` was killed after everything was back but before the old brain took saves again, every further run ended in `brain_moved`. Now it finishes. What was turned on or off in the old brain after that stays as it is, also when a second `config.json` is an older copy.
- That second run also names again what the old brain didn't take, and each search setting that this `config.json` has and the old brain hasn't, with the command that brings it over. `gbrain engine back --discard` from an older copy leaves what was chosen since alone.
- Commands and agents that asked the Rust engine's brain then were told to restart, which didn't help while `config.json` still named that brain. Now they're told to run `gbrain engine back` again, which finishes the way back, unless it had ended and their `config.json` is an older copy. After `--discard`, somebody whose `config.json` still names the folder is told how to open either brain.

Contributed by @DaCal90.
