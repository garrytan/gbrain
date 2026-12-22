---
kind: fix
---
Image imports reject zero-byte files before OCR or embedding, even when embedding is off. The error names the empty file. Restore the original image before retrying. This does not repair earlier imports.
