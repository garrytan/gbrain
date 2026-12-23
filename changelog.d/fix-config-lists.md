**`sync.exclude` keeps a folder out however you write it, and `gbrain config set` no longer drops the rest of a list.**

<!-- behavior-change: sync_exclude_spellings_13603 -->

### Fixed
- `sync.exclude` patterns that start with `/` or `./` (`/private/**`), and a list saved as JSON, were answered with "Set" and excluded nothing, so sync imported the folder. They now work like `private/`, in sync, lint, extract and every other step that reads the list. A list you already saved works after the upgrade. Pages imported earlier stay in the brain (#13603).
- `gbrain config set <key> a b` saved only `a` and said "Set"; it now writes nothing and prints the command with the whole list. `gbrain config unset <key> a` deleted the whole value; it now deletes nothing. A list that was cut this way earlier is still cut: check it with `gbrain config get sync.exclude` (part of #13620).

Contributed by @DaCal90
