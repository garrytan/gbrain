**Native checks use two Windows test machines per run instead of six.**

### For contributors
- The Windows console and ACL probes run as steps of the two Windows native cells instead of in four jobs of their own. Every test still runs on both Windows runner types, and the probes run even when an earlier test in the cell fails.
