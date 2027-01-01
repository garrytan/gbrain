**On the opt-in Rust engine, saving a whole page no longer loses the links you made by hand.**

### Fixed
- **A page keeps its links.** A new text without the links table deleted what `gbrain link` had made. The table stays now (`links_kept`), as facts and takes do. Reported by @DaCal90.
- A text put at the start of a section leaves the spaces of its first line alone.
- **`gbrain engine back` on another computer** than the one that moved the brain says so, instead of calling the folder damaged. Reported by @DaCal90.
- **Chats of days that the old engine's upkeep missed** are saved after the move: the Rust engine goes on from the day it got to, not two days back. Reported by @DaCal90.
- **`gbrain engine move --where-different page` stops for a file that `gbrain sync` couldn't take in.** Its page is the older one, and was committed over the newer file. Reported by @DaCal90.
- The list of what waited for your decision at the move gives a page's earlier text with its tags, so saving it again doesn't take them away. Reported by @DaCal90.
- **`gbrain engine back` brings back once more** when you commit, while it runs, a change to a page that an agent saved too. Otherwise the old brain had only the agent's text, and the next `gbrain sync` held the file. Reported by @DaCal90.
- **The kept copy of an older page stays.** A page deleted with a copy before the move, whose name a page of a stopped `gbrain engine back` had for a while, no longer loses that copy when the command is run again. Reported by @DaCal90.
