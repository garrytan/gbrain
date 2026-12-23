**Editing a pull request's title or description no longer restarts its checks.**

### For contributors
- The doc deletion guard, the fix-wave gate and the Rust master-preservation check ignore a title or description edit. Moving a pull request to another base branch still reruns the doc deletion guard and the Rust check. The doc deletion guard also reruns when the `allow-large-doc-deletion` label changes, and ignores other labels.
