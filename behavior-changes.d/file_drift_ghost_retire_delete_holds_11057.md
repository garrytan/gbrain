---
kind: fix
---
Ghost-page retirement apply in gbrain repair file-drift --held --side deleted --state file_gone --prefer file --apply now handles root metafiles, non-Markdown files, and subdirectory git-root sources without false revision conflicts, and gbrain repair file-drift --held compare hints now match the exact set selected by --held --side deleted --state file_gone --prefer file. Soft-deleting or purging a page whose file is absent or removed now clears its orphaned worktree_dirty, file_unreadable, and other sync holds atomically while keeping holds on live or still-present files, and gbrain sync unblock --apply followed by gbrain sync --no-pull releases holds that were already stuck on previously deleted pages.
