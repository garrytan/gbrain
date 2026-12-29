---
kind: fix
---
importImageFile now calls slugCollisionSkip (like importFromContent and importCodeFile) before writing, so an image whose slug is already owned by a different live file (a Markdown page at <slug>.md, or a case-only sibling on a case-sensitive filesystem) is skipped with skip_reason slug_collision and a warning naming both paths, rather than overwriting that page's body, type and source path while reporting imported. A genuine re-import of the same image is unchanged.
