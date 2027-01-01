**On the opt-in Rust engine, saving a whole page no longer loses the links you made by hand, and two moves of one brain can't get in each other's way.**

### Fixed
- **A page with both a `## History` and a `## Timeline` of dated entries keeps the one that a new text leaves out.** When the new text had only the history, the entries of the timeline were lost. Reported by @DaCal90.
- **A page keeps its links.** A new text without the links table deleted what `gbrain link` had made. The table stays now (`links_kept`), as facts and takes do. Reported by @DaCal90.
- **Replacing a section under a bigger heading** leaves a `## Timeline` below it alone too, and a text put at the start of a section leaves the spaces of its first line alone. Reported by @DaCal90.
- **Only one `gbrain engine move` or `engine back` of a Postgres brain runs at a time.** A second one, such as an agent's that got no answer in time, could open the old brain again or end in another folder, so that a confirmed page was in neither brain. Now it stops and says that one is running. Reported by @DaCal90.
- **`gbrain engine back` on another computer** than the one that moved the brain says so, instead of calling the folder damaged. Reported by @DaCal90.
- **Chats of days that the old engine's upkeep missed** are saved after the move: the Rust engine goes on from the day it got to, not two days back. Reported by @DaCal90.
- **`gbrain engine move --where-different page` stops for a file that `gbrain sync` couldn't take in.** Its page is the older one, and was committed over the newer file. Reported by @DaCal90.
- The list of what waited for your decision at the move gives a page's earlier text with its tags, so saving it again doesn't take them away. Reported by @DaCal90.
- **`gbrain engine back` brings back once more** when you commit, while it runs, a change to a page that an agent saved too. Otherwise the old brain had only the agent's text, and the next `gbrain sync` held the file. Reported by @DaCal90.
- **The kept copy of an older page stays.** A page deleted with a copy before the move, whose name a page of a stopped `gbrain engine back` had for a while, no longer loses that copy when the command is run again. Reported by @DaCal90.
