**`gbrain secrets key import` now repairs a key file this machine can't use.**

### Fixed

- When the key file was empty, cut short or readable by other users, `gbrain secrets key import` printed "Imported key" but left the file as it was, so the hidden originals stayed unreadable. The import now puts the key back, readable only by you. A key file that works isn't touched. (#13547)
- A new store key, and an original kept on this machine while a push hides it, are now written to disk before the original leaves its page or commit. This keeps a power cut from leaving an empty key file. (#13547)

Contributed by @DaCal90.
