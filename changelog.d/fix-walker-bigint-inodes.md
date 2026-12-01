**Import discovers directories with large inode numbers on WSL2 VirtioFS.**

### Fixed
- Preserve exact device and inode numbers when checking for directory cycles, so distinct directories on NTFS-backed VirtioFS are both scanned.

<!-- behavior-change: import_walker_bigint_inodes_10870 -->
