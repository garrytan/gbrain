**A pull request's checks no longer fail because master moved while they waited to start.**

### For contributors
- `check:public-surface` and `check:readme-append` find the merge base through the pull request merge commit's two parents. Before, they failed with "no merge base between HEAD and origin/master" when GitHub had already replaced that commit.
