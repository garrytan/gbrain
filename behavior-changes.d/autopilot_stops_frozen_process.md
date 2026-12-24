---
kind: fix
---
gbrain autopilot ends its own process when it runs the steps itself (a PGLite brain, or --inline), has not answered for an hour and has not written to the brain in that time; launchd or systemd starts it again and it continues from the files already finished. After three such stops in a row at the same step it stays off: `gbrain doctor` warns unattended_maintenance (state autopilot_stopped) and `gbrain autopilot --status` says PAUSED, both with the step and the fix `gbrain autopilot resume`; a newer gbrain version tries again by itself.
