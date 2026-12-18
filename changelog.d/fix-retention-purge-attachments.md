**The retention purge deletes the stored attachments of the pages it purges.**

### Fixed
- **Attachments after `pages purge-deleted` and the cycle's purge** — Purging soft-deleted pages past their retention left their attachments behind: on a managed brain the objects stayed in the storage backend with no row naming them, and on a classic brain both the files rows and the objects stayed. The retention purge now deletes the files rows of the pages it purges and, after commit, their objects in the storage backend; files kept in the brain repo (the git lane, imported images) are never sent to the backend.
