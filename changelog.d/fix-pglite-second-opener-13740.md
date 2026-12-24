---
important: data-loss
---
**A container and its host can no longer open the same local brain at once and lose pages (#13740).**

- **Upgrade every gbrain that opens the same brain**, in the container and on the host. An older version does not make this check, so pages can still be lost.
- **After a crash, the brain can stay closed for up to 90 seconds.** This applies when a container, a virtual machine or another computer had it open, or when the computer itself lost power. gbrain cannot see whether that session is gone, so it waits until 90 seconds after the session last reported. The refusal says so. A normal close frees the brain at once, and so does a crash on the same computer without a restart.

### Fixed
- When a container had a PGLite brain open through a mount of only the brain folder, a gbrain on the host could open the same brain. Pages saved there were reported as saved and then disappeared, with no error. The second gbrain is now refused with `pglite_busy` and told to close the other session. The same check covers virtual machines and other computers that share the folder.
- A crashed container could leave a brain that no other place could open again. The error blamed an older gbrain or a running `gbrain serve`.

Contributed by @DaCal90, who reported it.
