---
kind: fix
---
Removing, unhardening or moving a source whose folder sits in a larger Git repository now says that commits there are still pushed, and gives the commands to turn that off. Before, the push hook and the saved credential stayed on without a word. Sources you removed earlier are not listed: if one of them was a folder in a repository you still commit to, check that repository's .git/hooks/post-commit.
