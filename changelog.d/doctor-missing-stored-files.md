**`gbrain doctor` tells you when a file you moved to the file storage is gone.**

### Added
- `gbrain doctor` names files from your notes folder that were moved to the file storage and are no longer there (`stored_file_pointers`). It lists the `.redirect.yaml` files that lead to nothing, so you can put the original back from a backup or delete the pointer. It checks up to 500 of them for at most 5 seconds, says when it stopped early, and runs only on your own machine with a file storage set up (#13447).
