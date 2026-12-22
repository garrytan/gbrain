---
important: data-loss
---
**The nightly pattern pages no longer replace what you wrote on them.**

### Fixed
- On a managed brain, `gbrain dream` prepares its pattern pages first and publishes them afterwards, sometimes on a later run. It published over whatever the page held by then, so a line you had added was gone from the page and its file. Now a prepared text replaces only the version the model read. A page you edited or deleted since stays as you left it, and the phase result lists it in `kept_edited`. Contributed by @DaCal90 (#13524).
- A model that rewrites an existing pattern page without reading it first is now refused, as `put_page` does, so it can read the page and keep your text.

### Upgrading
- Text that was already replaced is still in `gbrain history` and in Git. Nothing is restored by itself.
