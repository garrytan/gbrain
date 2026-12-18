**`gbrain files verify` checks the images sync imported from the brain repo against the repo, not the storage backend.**

### Fixed
- **`files verify` and imported images** — Sync records each image it imports from the brain repo as a files row without a storage-lane stamp, and `gbrain files verify` looked for every such row in the storage backend: a brain with imported images failed verify, with each image UNVERIFIABLE (and the advice to delete the rows) when no backend is configured, or MISSING when one is. A row without a lane stamp whose file is in its source's working tree is now checked against that file, hash included; any other unstamped row (an upload recorded before writers stamped their lane) is still checked in the backend.
