---
important: security
---
**The XML parser used by the S3 storage client moves to a patched release that closes a slow-input denial of service (GHSA-7cfw-w2rf-f3jc, GST-4737).**

### Fixed
- `fast-xml-parser`, which the AWS SDK uses to read S3 responses, is pinned to 5.12.1 or newer.
- 5.12.0 and older could spend quadratic time validating a crafted attribute list, which let one hostile XML response stall the process.
- No settings or commands change; reinstall or upgrade to pick it up.
