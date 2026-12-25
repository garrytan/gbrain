**The daily stable run says how many workflow files differ from master, and tries again when GitHub runs out of time comparing them.**

### For contributors
- GitHub's own token can move `stable` to a release only while about 4 or fewer files in `.github/workflows/` differ from master. The daily run and `promote-stable.yml` now log that number and the file names, and warn past 4. After GitHub's timeout they try the same push up to twice more, then stop without changing anything and say what to do (docs/RELEASING.md, "Stable channel promotion").
