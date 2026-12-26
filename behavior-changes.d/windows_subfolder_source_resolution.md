---
kind: fix
---
On Windows, the source resolver now maps any folder under a registered source's local path to that source, at every depth. Before, a folder only matched when it was the source's root, so commands run in a subfolder fell back to the default source. This affected put and every other source-resolved command, as well as sync and storage given a repo path. The containment check now uses the platform separator, as other path checks in gbrain already do. A sibling folder whose name starts with the same text still never matches, and the deepest registered source still wins. Linux and macOS are unchanged.
