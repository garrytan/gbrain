**Undoing a taken-back extraction run no longer brings back facts of a conversation you erased for good.**

### Fixed
- `gbrain repair conversation-run`, and its `--undo`, leave the facts of a conversation alone when its page was purged in between, on a brain without managed writes too. A conversation that is only deleted keeps its facts for when you restore it.

Contributed by @DaCal90.
