---
important: data-loss
---
**A schema pack file is read whole or refused with the line number, so `gbrain schema` no longer deletes the types below a line it could not read.**

<!-- behavior-change: schema_pack_read_whole_13510 -->

### Fixed
- When a value in a pack file ran onto a second line, or nested keys were indented by four spaces, the pack loaded without everything below that line. `gbrain schema validate` answered `valid manifest`, and the next `gbrain schema add-type` or `schema_apply_mutations` wrote the short version over the file. Pack files are now read by a full YAML parser, so wrapped values, other indentation, quoted text over several lines and text such as `C#` mean what they mean in any YAML tool. (#13510)
- A file with an error, a key given twice (in `pack.json` too), a second document, a number too long to keep or an encoding other than UTF-8 is refused with the line number where there is one, and the file keeps its bytes.
- `gbrain schema lint <name>` says what is wrong with a pack it cannot read instead of `Pack not found`, and a refused `gbrain schema fork` no longer leaves an empty folder that blocks the next try.
- **Not repaired for you:** types an earlier version already deleted from a pack file don't come back. Restore them from your own copy or version control.
