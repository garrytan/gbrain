---
bump: patch
---

### Fixed

- On Windows, a command run from a subfolder of a registered source now resolves to that source, as it already did from the source's root folder and on Linux and macOS. Before, `gbrain put` run from `my-repo\notes` saved the page to `default` without any warning. Sync and storage commands given a repo path are fixed the same way. Contributed by @Barack-zero-to-one.

<!-- behavior-change: windows_subfolder_source_resolution -->
