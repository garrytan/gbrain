**The hourly 1Password sync starts again by itself after a restore on the Rust engine too, and an item you go back to keeps its settings.**

### Fixed
- **Restored without `onepassword-sync.json`:** `gbrain autopilot` on the Rust engine now notices a connected vault whose sync schedule is missing and goes on syncing. `gbrain serve` and the other engines' autopilot did so already.
- **Back to an older 1Password item:** move the tag to another item and back, and the older key has its title, user name and GitHub permissions again. Whether GBrain may use the key stays what you said last. Thanks to @DaCal90 for both reports.

### Added
- `gbrain creds 1password preview` also says how many items stay out because they have no tag for GBrain. A sync doesn't open them, whatever other tags they have.
