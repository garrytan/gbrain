**A shared brain checkout catches up with its remote by itself in three more cases where it used to wait for someone.**

<!-- behavior-change: checkouts_catch_up_by_themselves_15140 -->

### Fixed
- **Local commits you keep on this machine no longer keep the remote's changes out.** With automatic publishing off, a checkout that had commits of its own stopped updating for good. Autopilot now merges the remote's commits into it and still pushes nothing. Edits to the same lines stop it, as before, with the file named (#15140).
- **One unfinished edit no longer stops the 30-minute pull for good.** The pull still leaves a checkout alone while someone works in it. Once it has been behind for an hour, it moves past every file the update doesn't touch. A file that is in the way is left as it is and named.
- **A file you deleted stays deleted.** When you had removed or renamed a file without `git add` and the remote then changed it, a pull used to bring it back without a word. It now counts as a change of yours: the pull stops and names the file.
- **A note you staged is no longer lost when its folder is replaced.** When the remote had put a link or a file in place of a folder, or a folder in place of a file, a pull or `gbrain sync` cleared the way, and a note that was staged with `git add` but not committed went with it. Git does this too. gbrain now stops first and names the note. Contributed by @DaCal90.
- **`gbrain doctor` notices a checkout that stopped asking its remote.** If the last fetch is over 12 hours old, doctor asks the remote. `checkout_lagging` fails when changes are waiting or the sign-in is refused, and warns when the remote doesn't answer.
- **Each branch has its own clock.** When you visited another branch that was level, the count of how long your usual branch had been behind started again, so doctor said all was well. It now counts on. Contributed by @DaCal90.
- **Your agent hears about it when it saves.** Once a checkout has been behind for 6 hours, `put_page` and timeline writes into it say so in `lastPushStatus`, with the command that fixes it.
- **The helper script without gbrain keeps more in a sparse checkout.** `brain-commit-push.sh --pull` now also stops, and names what is in the way, for a file of yours in a folder that the remote turned into a file, and for text that your own Git filter leaves out of commits. `gbrain sources refresh` does the same for a file of yours where the remote now has a folder.
