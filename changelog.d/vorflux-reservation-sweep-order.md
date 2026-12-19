**The freed-space sweep now visits requests in number order and retries receipts skipped by older releases.**

### Fixed
- Across multiple batches of 1,000 requests, the one-time freed-space sweep sorted request numbers as text. A batch could advance the numeric cursor past requests it never visited, leaving their reservations charged. The sweep now uses number order and a new checkpoint. Brains that already ran the old sweep run it once more after the upgrade, so `freed_bytes` can rise once. Receipts already adjusted do not release bytes again.
