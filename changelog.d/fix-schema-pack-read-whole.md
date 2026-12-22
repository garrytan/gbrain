---
important: data-loss
---
**A schema pack file is read whole or refused with the line number, so `gbrain schema` no longer deletes the types below a line it could not read.**

<!-- behavior-change: schema_pack_read_whole_13510 -->

### Fixed
- When a value in a pack file ran onto a second line, or nested keys were indented by four spaces, the pack loaded without everything below that line. `gbrain schema validate` answered `valid manifest`, and the next `gbrain schema add-type` or `schema_apply_mutations` wrote the short version over the file. Wrapped values, deeper indentation, lists in the column of their key, a `---` first line and text such as `C#` are now read as YAML reads them. (#13510)
- A line that still cannot be placed, a key given twice or a second document is refused with its line number, and the file keeps its bytes.
- `gbrain schema lint <name>` says what is wrong with a pack it cannot read instead of `Pack not found`, and a refused `gbrain schema fork` no longer leaves an empty folder that blocks the next try.
