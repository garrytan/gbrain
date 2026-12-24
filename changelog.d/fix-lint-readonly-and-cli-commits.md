---
important: data-loss
---
**Lint no longer blocks a clone's pulls, and page writes from the command line reach Git without a running `gbrain serve`.**

<!-- behavior-change: cli_writes_reach_git_13794 -->

### Fixed
- `gbrain lint --fix` and the dream cycle changed files in checkouts gbrain only pulls into: clones added with `gbrain sources add --url` on an unmanaged brain, and read-only mirrors. The next upstream change to such a file then blocked every pull. Lint now only reports there and says why. If `gbrain lint --fix` can't read the brain, it leaves gbrain's own `clones` folder alone. While another gbrain holds the brain, it also says elsewhere that it couldn't check. (#13794, reported by @DaCal90)
- On a managed brain with Git durability on, only a running `gbrain serve`, `jobs` or `autopilot` committed and pushed saved pages. Used from the command line alone, the last pages stayed uncommitted and unpushed, with no word about it. Now each command that saves pages commits and pushes them before it exits, also those earlier commands left behind. It waits at most 10 seconds and says when something hasn't reached Git yet. It never starts embedding or other work that calls a provider for this. (#13794)
- A commit or push that a stopping gbrain process interrupts is tried again at once by the next one, instead of after 30 seconds.
- Making a source a read-only mirror, or turning its Git durability off, now also stops commits and pushes that were already waiting. Before, a page saved earlier was still pushed. The command first lets a push that has already begun finish, for up to 15 seconds, and says so if it's still running. When several sources share one checkout, a push for one of them still takes along pages of the others that were already committed.
- When a commit by gbrain fails while someone else stages an edit of the same file, that staged edit stays. An edit that was already staged, and that differs from the page on disk, is kept too: gbrain commits the page, says so, and names the command that shows the staged version (`git show refs/gbrain/replaced-staged/<id>`). gbrain never pushes that copy; a `git push --mirror` of your own includes it, like every other ref. Left over, as before: in the instant between that check and gbrain's own `git add`, an edit that is staged, or a staged version whose file changes on disk, is replaced in the index without a copy.
- `gbrain lint` on a PGLite brain now reads the settings and schema pack stored in the brain. It opened an empty database instead.

### If a clone is already blocked
- `gbrain sync --source <id>` names the changed files. `gbrain repair url-clone-fences --source <id>` restores the ones that differ only by fact rows gbrain added. For any other file, look at `git diff` in the clone first: the change can come from an older `gbrain lint --fix` or from you. gbrain never restores such a file on its own.
