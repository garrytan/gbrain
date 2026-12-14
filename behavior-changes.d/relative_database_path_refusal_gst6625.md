---
kind: breaking
exception: data-loss
---
GBrain now saves new database paths as absolute paths. Init, mounts add, config set database_path and engine migration resolve a relative path once, from the folder where you run the command. If the selected host or mount already has a relative database_path or a path for another operating system, GBrain stops before opening or creating a database rather than risk writing to a different brain. Other destinations still work. Run gbrain doctor --only database_path_relative --json, confirm where the existing database lives, then set the host path with gbrain config set database_path ABSOLUTE_PATH or correct that mount's database_path in mounts.json. No saved path is changed automatically.
