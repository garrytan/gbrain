**A remote write can no longer publish under a member its sign-in was moved away from after the write was queued.**

### Fixed

- A remote write whose caller snapshot names a member that its credential is no longer bound to is now refused with `permission_denied`, both when the write is admitted and when the queued write is published. Before, a token or OAuth client rebound to another member (or unbound) between admission and publication could publish a queued write as the replacement member, or as nobody on an unrestricted page.
- A caller that names no member, such as an agent job's tool runner, is now held to the member its credential was bound to when the write was queued.
- A new page queued by a member keeps that member as its reader even if the credential is briefly unbound while the write is prepared; the write is refused instead of publishing an open page.
