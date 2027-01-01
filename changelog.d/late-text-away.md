**Text that gbrain keeps for you is still named after the drive with your notes was unplugged for a while.**

### Fixed
- When gbrain can't put late text back into your note by itself, it keeps the text and tells you. It forgot about it when it looked while the drive with your notes was away: the text stayed on the drive, in a hidden folder, but nothing named it any more. The same happened when the drive went away in the middle of a Git pull.
- On a brain with the rust-next engine, `gbrain sync --json` also says that such text is kept, under `notices` as on the other engines. Until now only the text output said it.

Contributed by @DaCal90.
