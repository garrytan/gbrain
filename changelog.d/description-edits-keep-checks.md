**Editing a pull request's title or description no longer restarts its checks.**

### For contributors
- The doc deletion guard, the fix-wave gate and the Rust master-preservation check ignore a title or description edit. Moving a pull request to another base branch still reruns them. The doc deletion guard also reruns when the `allow-large-doc-deletion` label changes, and ignores other labels.
- These three checks run on Ubicloud's 2-core machines, so they no longer wait for a free GitHub-hosted one.
