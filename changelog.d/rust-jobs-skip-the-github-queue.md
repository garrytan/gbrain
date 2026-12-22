**The Rust engine checks no longer wait in GitHub's shared runner queue.**

### For contributors
- In `rust-engine.yml` the checks job runs on an 8-core Ubicloud machine, and the scope, reuse and tree jobs run on 2-core ones. Pull requests from forks and the scheduled run stay on GitHub-hosted runners. The macOS jobs are unchanged.
