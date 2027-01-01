**`gbrain engine back` keeps every confirmed save, also from agents that still run the release before, and one that was stopped near its end finishes when it's run again.**

### Fixed
- An open `gbrain serve` of 0.60.897.0 went on confirming saves in the Rust engine's folder while a later `gbrain engine back` ended, and those saves weren't in the brain that is in use. The same happened after `gbrain engine back --discard`. Now the folder closes for the older program too: it saves nothing there any more, and says so. Both commands take up to two seconds longer for that.
- The Rust engine pushes your notes once a minute, so the last saves before `gbrain engine back` weren't on the remote, and nothing said so. Now the way back pushes them. If that doesn't work, it names the source, the reason and the command that tries again. The brain is in use again before that, so a remote that doesn't answer keeps nobody from it.
- After a time on the Rust engine, `gbrain doctor` blamed an unknown writer for that engine's own commits. It knows them now.
- When GBrain pushes the notes to Git and `gbrain engine back` was killed after everything was back but before the old brain took saves again, every further run ended in `brain_moved`. Now it finishes. What was turned on or off in the old brain after that stays as it is, also when a second `config.json` is an older copy.
- That second run also names again what the old brain didn't take, and each search setting that this `config.json` has and the old brain hasn't, with the command that brings it over. `gbrain engine back --discard` from an older copy leaves what was chosen since alone. If the brain was moved again since, both commands refuse there and name the folder that is in use.
- `gbrain transcripts archive off` said that no more chats are saved, also where `config.json` still named a Rust brain that somebody had left. Now it says that this brain isn't in use any more.
- Commands and agents that asked the Rust engine's brain then were told to restart, which didn't help while `config.json` still named that brain. Now they're told to run `gbrain engine back` again, which finishes the way back, unless it had ended and their `config.json` is an older copy. After `--discard`, somebody whose `config.json` still names the folder is told how to open either brain.

Contributed by @DaCal90.
