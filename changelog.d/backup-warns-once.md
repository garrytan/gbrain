**A backup to a public repository, or to one GBrain can't check, now goes through with one warning.**

### Changed
<!-- behavior-change: public_backup_warns_once -->
- `gbrain sources push`, the automatic backups after a turn and `gbrain bootstrap` used to refuse a repository they couldn't prove private, so offline and self-hosted Git users had no backup until they found a setting. Now you get one warning per repository, and again if it turns out to be public later. **If your workspace pushes to a public repository, its unsent commits go out with the next push; make the repository private first if you don't want that.** iMessage days still stay out of a repository known to be public.
