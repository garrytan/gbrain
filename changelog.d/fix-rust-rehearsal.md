**`gbrain engine move` to the opt-in Rust engine now gets through while your agents go on saving, and says plainly why a brain takes no saves when it has moved.**

### Fixed
- **A try that stopped no longer sends you round in circles.** The move names files that nobody committed. What your agents saved while you committed those stopped the next try with new names, so a brain with a busy agent never got over. The move now remembers for a day when you first tried, and what gbrain saved since then goes along: the Rust engine commits it.
- **A commit in one of your repositories during the move no longer stops it** at the first look. Each repository is read right before its pages are held against it.
- **A fact that somebody forgot no longer keeps a brain from moving.** Where gbrain commits by itself, the file it writes for a forgotten fact was taken for a commit that nobody had read, and the hint to run `gbrain sync` didn't help.
- **Files with a colon in their title** (`title: Re: lunch`) no longer count as unreadable in the move and in `gbrain sources git-gap`. `gbrain sync` reads them. The Rust engine now reads and saves the same ones as `gbrain sync`, such as `title: @home tasks`, `title: [Draft] Plan` and `in-reply-to: Re: budget`. Reported by @DaCal90.
- **A save into a brain that moved says so.** An agent that still had the old brain open got "Server-side failure" and "may have partly run". The new code `brain_moved` says that nothing was saved, and to start its `gbrain serve` again once the move is done. `gbrain sync` through a running `gbrain serve` answers the same way.
- **A commit in one of your repositories during `gbrain engine back` no longer stops it** with "it is missing". The Rust engine reads nothing new while the old brain takes over, and the old brain reads that commit with its next `gbrain sync`.
- **A page that got another name between two tries of `gbrain engine back` comes back.** When the first try had stopped late and you then renamed the page's file, the second one left the page out, and `gbrain sync` refused it with `purged_content`. The file itself was never touched. Reported by @DaCal90.

### Changed
- The guide to copying a brain says what `gbrain restore` brings back for a page that was deleted before: the text of its last commit, which can be older.
