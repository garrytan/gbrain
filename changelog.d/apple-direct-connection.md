**Calls to GBrain Helper go straight to the Mac app.**

### Fixed
- iMessage sync, and reading and changing Apple Contacts, connect directly to GBrain Helper at the address in your settings.
- Contacts on another Mac are reached directly, or through the proxy you set on that source with `--proxy`. If you relied on a general proxy setting to reach that Mac, set `--proxy socks5h://<host>:<port>` on the source instead.
