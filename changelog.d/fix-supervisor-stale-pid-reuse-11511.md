### Fixed

- Stale supervisor PID files left behind after a reboot or crash no longer block restart when the operating system reuses that PID for another program. The supervisor now pairs its PID file with a kernel-locked sibling file and checks live process identity before holding or replacing the lock, so `gbrain jobs supervisor start` recovers automatically, `status` and `doctor` report accurate liveness, and `gbrain jobs supervisor stop` never signals an unrelated process (#11511).
