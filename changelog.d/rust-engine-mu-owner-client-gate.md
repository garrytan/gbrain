**A second `gbrain serve --http` on the brain host now lets in only the owner's own key on a multi-user Rust brain, as the first one does.**

### Fixed
- On a multi-user Rust brain, a second HTTP server started on the same machine as the brain (one that reaches the brain through the owning process) now checks each request's key. Only a key bound to the brain's owner gets in, and every other key is refused with `permission_denied` before any tool runs. Before, that server answered every key.
- The owner's key on that second server still reads the owner's private pages and pages only the owner may read, and an `on_behalf_of` audience sent with a call is still checked.
- The owner id stored in `access.owner_member` is read the same way on every server. Stray spaces around it no longer lock the owner out, and an ill-formed value names no owner.
- A call that reaches an HTTP server while its process is taking the brain over now waits until the brain is open, and then gets the same check as any other call.

### Known limits
- On the second server, the owner's calls that name another person, audience, guest or room are applied as the owner's own narrowing, while the first server refuses them.
- The tool list on every HTTP server of a multi-user brain still shows tools that a key other than the owner's cannot call.
