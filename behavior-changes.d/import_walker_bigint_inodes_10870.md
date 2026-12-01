---
kind: fix
---
Import preserves exact device and inode numbers when checking for directory cycles, so distinct directories on WSL2 VirtioFS are both scanned.
