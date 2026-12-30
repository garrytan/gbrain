---
kind: default
---
A brain on the opt-in Rust engine (engine "rust-next") is now backed up once a day by gbrain autopilot, into a folder beside the brain (<brain>-backups), and the last seven backups stay. The first one takes about as much room as the brain itself, the later ones only what is new, and room is always left on the disk. The folder has your private pages, and only you can read it. gbrain config set backup.folder <folder> puts it on another disk, and gbrain config set backup.daily false turns it off. PGLite and Postgres brains are not affected.
