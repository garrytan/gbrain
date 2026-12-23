**On Windows, a command run in a subfolder of a source uses that source.**

### Fixed
- On Windows, only the top folder of a source counted as that source. `gbrain put` in `my-notes\projects` saved the page to `default` without a warning, and `gbrain sync --repo` and the storage commands chose the source for a folder the same way. Now every folder below a source belongs to it, and the innermost source wins. A subfolder of an archived source is refused, as on Linux. On every system, a source whose folder is `/` or a drive such as `C:\` covers the folders below it. Pages saved to `default` by mistake stay there: `gbrain list --source default` shows them.

Contributed by @Barack-zero-to-one (#13571).

<!-- behavior-change: windows_subfolder_source_13581 -->
