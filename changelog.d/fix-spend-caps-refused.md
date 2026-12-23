---
important: security
---
**`gbrain config set` refuses a spending cap it can't read, such as `0,50` or `$0.50`, instead of saying "Set" and spending up to the default.**

<!-- behavior-change: spend_caps_refused_13511 -->

### Fixed
- 28 spending caps were stored as typed, and gbrain then used its default (up to $25) or $0 when it couldn't read them. A value that would not be applied as written is now refused with the accepted form, and the cap set before stays. (#13511)
- `off` on a cap that knows only `unlimited`, and `0` on a cap that reads `0` as its default, are refused for the same reason.
- **Not repaired for you:** a cap already stored that way stays stored, and another amount is in force, usually the default or $0, until you set it again as a plain number such as `0.50`.

### Added
- `gbrain doctor` has a `spend_caps` check that lists caps saved by an earlier version that gbrain can't apply, with the amount gbrain reads instead. `gbrain config get` warns about the same value.
