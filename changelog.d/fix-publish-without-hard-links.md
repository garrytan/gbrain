**gbrain can back up to an exFAT drive, and can save pages with its home folder on one (#13519).**

### Fixed
- `gbrain backup create --output <file on an exFAT drive>` saves the backup. It used to write the whole archive, stop with `EPERM: operation not permitted, link`, and delete the finished archive, so no backup could be made on such a drive. Some network shares and mounted buckets have the same limit.
- With `GBRAIN_HOME` on such a disk, pages can be saved. Every write used to fail, because gbrain could not create its own identity file there.
- `gbrain auth local-writer register cli --replace` on such a disk saves the new credential. It used to revoke the old one and then fail.
- Usage events and `gbrain sources reconcile --out` are saved there too. So is the relay token, if other accounts can't read the disk.

### Good to know
- Nothing changes on disks with hard links, and gbrain still never replaces a file that already has the name.
- An exFAT drive keeps no file permissions, so whoever holds the drive can read the backup.
- `gbrain init` on an exFAT disk still ends with an error, because the packaged skills can't be installed on a disk without file permissions. The brain it creates works.
- If gbrain is killed at the exact moment a file gets its name on such a disk, an empty file can stay behind. For a backup, delete it or pick another name. For gbrain's own identity files, the next command names the file and says what to do.
