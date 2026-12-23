**The Semgrep check no longer downloads every branch on each push.**

### For contributors
- Semgrep fetches the pull request's own commits and only the file contents it compares, instead of the full history of all branches, which took about two minutes on every push. What it scans and when it fails is unchanged.
