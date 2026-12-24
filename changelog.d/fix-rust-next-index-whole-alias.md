**The native Rust index looks up an alias only when it is the whole query.**

### Changed
- `gbrain-next-index` no longer adds a page because its alias stands between commas, semicolons or line breaks in a longer query. A page is still found when its alias is the whole query, in any capitals. The engine is not active by default, so no brain in use changes.
