**Releases no longer reuse files that other test runs saved.**

### For contributors
- The release, promotion and daily stable workflows now download Bun and its packages fresh every time. Before, they took Bun from GitHub's shared store, which every test run on `master` can write to. We know of no case where a saved file was changed.
