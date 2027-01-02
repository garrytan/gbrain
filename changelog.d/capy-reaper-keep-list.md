**The operator reaper for Ubicloud test machines now leaves the machines on the keep list alone.**

### Fixed
- `scripts/ubicloud/reap-expired.ts` reads the keep list before it destroys anything. A machine whose owner has a future `until` is printed as `kept until ...`. A missing or unreadable list destroys nothing and exits 4.
