**`gbrain skillpack reference <skill> --apply-clean-hunks` now updates a file completely or leaves it alone, and says which one it did.**

### Fixed
- An update that removed a line starting with `--` (such as a `---` rule), or added one starting with `++`, stopped at that line and still reported success. The skill was left half old and half new, and in a Claude Code or Codex install the next check offered the same update again. The command now writes gbrain's exact version, including the final newline. Contributed by @DaCal90 (#12344).
- If a change matches more than one place in your file, the file now stays exactly as it was. Before, the other changes were written and the file was reported as `partial`. The status is now `conflict`, and `summary.filesPartial` in the `--json` output is now `summary.filesConflicted`.
- If an earlier update left one of your skills half updated, run `gbrain skillpack reference <skill>` to see what differs. The same command with `--apply-clean-hunks` finishes the update, and also overwrites any edits you made to that skill.
- In a Claude Code or Codex install, an edit you save while the update runs is now kept, and the file is reported as `refused_local_edit`. The version an update replaced stays in `.gbrain-replaced/` in that skills folder, and the output says where. You can delete that folder at any time.
- If two files of a skill in your workspace are really one file, because one links to the other, the command stops before it writes anything and names both.
