**The remaining read-only Linux jobs no longer wait in GitHub's shared runner queue.**

### For contributors
- The upgrade matrix, TLA+ specs, nightly convergence, `rust-next`, the short Rust engine jobs, actionlint, the README quick start and two planning jobs run on Ubicloud in this repository. Pull requests from forks, releases, and jobs with secrets or write access stay on GitHub-hosted runners. Setting the repository variable `LINUX_JOBS_ON_GITHUB` to `true` sends them back.
