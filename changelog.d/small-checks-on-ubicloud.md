**Four small pull request checks start sooner, and Semgrep no longer downloads every branch.**

### For contributors
- Semgrep, actionlint, the README quick start and the Scale tier plan run on Ubicloud for branches in this repository. Pull requests from forks stay on GitHub's machines. Setting the repository variable `SMALL_CHECKS_ON_GITHUB` to `true` sends all four back without a commit.
- Semgrep fetches the pull request's own commits and only the file contents it compares, instead of the full history of all branches, which took about two minutes on every push. What it scans and when it fails is unchanged.
