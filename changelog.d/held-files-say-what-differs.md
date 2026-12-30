**A file that sync holds now says what differs from its page.**

### Fixed
- When `gbrain sync` holds a file because its page differs, the hold now names
  the parts that differ, such as the title or the body, and never shows their
  text. Before, a page could be held while `gbrain repair file-drift` read it as
  equal to its file, and nothing said why. Reported by @knicolov (#14544).
- `gbrain repair file-drift --held` without `--prefer` only compares, but its
  JSON printed an `apply_command` that was always refused. It now leaves that
  out, and names the command that previews the release of the pages that agree
  with their file.
