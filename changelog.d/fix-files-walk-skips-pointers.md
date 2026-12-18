**`gbrain files mirror`, `redirect` and `sync` leave `.redirect.yaml` pointers alone instead of treating them as files.**

### Fixed
- **Redirect pointers in the `files` walk** — The walk behind `files mirror`, `files redirect` and `files sync` collected `*.redirect.yaml` and `*.redirect` pointers as files: a second `files redirect` replaced each pointer with a pointer to the pointer, and `files restore` then printed `Restored` while bringing back pointer files instead of the originals. The walk now skips pointers, which `files restore`, `files clean` and `files status` already read as pointers.
