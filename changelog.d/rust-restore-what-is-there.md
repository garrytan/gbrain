---
important: data-loss
---
**One unreadable repository no longer keeps a whole backup of a Rust engine brain from being restored.**

### Fixed
- `gbrain engine restore` stopped with nothing restored when the backup lacked a part of one repository's commits, for example of a clone made with `--filter`, or when the disk had damaged one of them. Now every page and fact comes back, also from backups that older versions made, and the command names the repository whose history couldn't be made again. Its pages can be read and searched until `gbrain sources add <source> --path <folder>` says where the repository is.
- `gbrain engine backup` checks the commits it has each time, says which repository's commits a restore couldn't bring back and what helps, and ends with exit code 1 then. Damaged ones are written anew from your repositories. `gbrain engine backup --list` and `gbrain doctor` name such a repository too, and the last backup that has its commits is kept until a newer one does.
- After `gbrain engine restore --replace`, chats and Google go on as they are set in the brain that was there, and no longer as they were at the time of the backup.
- A page in a source whose repository can't be read at the moment is shown as the brain read it last, with a notice, instead of `unknown_source`.

Contributed by @DaCal90.
