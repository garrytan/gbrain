---
kind: fix
---
A gbrain process that has a local (PGLite) brain open now notices when its folder is moved, deleted or copied over. It stops using the brain, writes nothing more to the folder and answers brain_folder_replaced, so a backup you put back is no longer damaged by a session that is still open. Close that session and start a new one to use the brain that is there now. gbrain autopilot ends in that case and its service starts it again. A brain that was damaged this way before is not repaired: copy its backup back once more with all sessions closed.
