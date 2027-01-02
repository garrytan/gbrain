**GBrain now counts what it asks 1Password, and a job with many keys pauses before it uses up your daily limit.**

<!-- behavior-change: onepassword_counts_and_pauses -->

### Added
- `gbrain creds 1password status` shows how many requests GBrain sent 1Password in the last 24 hours and how many items it opened. 1Password doesn't tell programs how much of the account's limit is left, and the status says so.
- `gbrain creds 1password connect --move` goes over to another vault or 1Password account. Every key stays in use, and so does every key you picked to send. A different key in the new vault replaces nothing until you choose.

### Changed
- A sync with many new keys opens as many as fit, saves them, and goes on with the rest in the next hours by itself. Keys in use go first.
- A key that its service refuses is tried again after 1, 2, 4 hours and so on, later once a day, and no longer every hour. `gbrain creds 1password sync` tries it at once.
- A picked key that differs on both sides is no longer opened in 1Password every hour.

### Fixed
- If 1Password's limit is reached in the middle of a sync, the keys that came in before it are kept.
- Three cases of keys sent to 1Password: a key you set in GBrain stays your own when its item has another type; a write whose answer comes late is known as GBrain's own; and a key you change again after a lost answer goes out without a false conflict. Reported by @DaCal90, who also found five cases in this change before it was released.
