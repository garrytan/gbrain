**A backup from before a move of the machine key restores again as a whole.**

### Fixed
- After `gbrain custody machine-key new`, restoring a backup made before it stopped with a conflict about `saved-keys`, and you needed `--only` to bring back anything else. GBrain renewed that key itself and still has the earlier one, so there is no conflict.
