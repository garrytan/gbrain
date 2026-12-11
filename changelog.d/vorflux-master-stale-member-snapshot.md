**A remote write can no longer publish under a member its sign-in was moved away from after the write was queued.**

### Fixed

- A remote write whose caller snapshot names a member that its credential is no longer bound to is now refused with `permission_denied`, both when the write is admitted and when the queued write is published. Before, a token or OAuth client rebound to another member (or unbound) between admission and publication could publish a queued write as the replacement member, or as nobody on an unrestricted page.
