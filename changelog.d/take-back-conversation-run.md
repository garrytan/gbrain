**You can take back everything one run of `gbrain extract-conversation-facts` saved, as a group, and put it back.**

### Added
- `gbrain repair conversation-run --since <time>` shows how many facts a run saved, which of them stay because you confirmed, corrected or built on them, and a few examples. Nothing changes until you run the apply command it prints. The facts leave recall, older facts the run had replaced come back, and takes made only from the run's facts are struck through in their pages. Your own text stays as it is.
- The conversations then count as unread, so a better model can read them and save the same facts again.
- `--until`, `--source` and `--model` narrow it. A stopped take-back goes on when you run it again, and `gbrain repair conversation-run --undo <id>` restores the group.
- `gbrain extract-conversation-facts` prints the exact take-back command when it starts and when it ends (`take_back_command` with `--json`). Each saved fact now records which model read it.

### Fixed
- `gbrain extract-conversation-facts` stops after five conversations in a row could not be saved, for example on a full disk. Before, on a brain that saves directly to its database, it went on, paid the model for every conversation left and kept nothing. Run the same command again once the cause is fixed: finished conversations are not read again.

To undo this change, revert it: facts already taken back stay expired.
