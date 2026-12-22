---
kind: fix
---
A full or read-only disk no longer makes gbrain treat a local (PGLite) brain as damaged. Commands stop with disk_unwritable and leave the brain as it was. If an earlier release already refuses to open your brain after the disk filled up, free some space and run gbrain pglite-repair --recheck before you agree to a repair. It opens a temporary copy, and if the copy opens, gbrain uses the brain again. A config.json that exists but cannot be read is also no longer replaced by any command that saves settings.
