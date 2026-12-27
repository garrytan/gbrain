---
kind: fix
---
On a brain where GBrain manages the Git checkout, the cleanup of deleted pages after 72 hours leaves a file you put back at a deleted page's path, also when you have not committed it yet. It removes only the page's record. After you commit the file, sync holds it and gbrain repair file-drift brings the page back once you agree.
