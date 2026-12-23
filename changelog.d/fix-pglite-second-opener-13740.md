---
important: data-loss
---
**A container and its host can no longer open the same local brain at once and lose pages (#13740).**

### Fixed
- When a container had a PGLite brain open through a mount of only the brain folder, a gbrain on the host could open the same brain. Pages saved there were reported as saved and then disappeared, with no error. The second gbrain is now refused with `pglite_busy` and told to close the other session. The same check covers virtual machines and other computers that share the folder.
- A crashed container could leave a brain that no other place could open again. The error blamed an older gbrain or a running `gbrain serve`. The brain now opens 90 seconds after the last report.
- After a crash or power loss of such a session, the brain opens again at most 90 seconds after that session last reported. A normal close still frees it at once, and so does a crash on the same computer without a restart.
- Upgrade every gbrain that opens the brain. An older version does not make this check.

Contributed by @DaCal90, who reported it.
