**Undo keeps the skill version it just replaced, and a large optimizer history no longer blocks evolve.**

### Fixed
- `gbrain skills undo` can always get back the copy an activate or undo just replaced. Before, a version first stored more than 90 days earlier could be pruned from the history the moment it stopped being live.
- `gbrain skills evolve`, `diff`, `activate` and `undo` leave the optimizer's `skillopt/` folder out of a live skill's 64-file, 1 MiB and depth limits, so a skill with a large optimizer history can be evolved and undone again. A `skillopt` that is a symlink is still refused.
