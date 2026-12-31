**A Google contacts sync no longer gets slower with every contact you purged.**

### Fixed
- **Purged contacts cost a sync almost nothing.** Since 0.60.897.0 GBrain went through all purged pages of the source again and again for each contact it saved, so a few hundred purged contacts made a sync many times slower, on PostgreSQL and PGLite. A contact that has its page now reads none of them, a purged one only its own mark, and a new one reads them once. What stays out of the brain is the same as before. Found by @DaCal90.
