---
kind: fix
---
gbrain bootstrap harness --harness <app> now changes only that app; before, it disconnected the other apps gbrain had connected. gbrain bootstrap harness without --harness, and --remove, still cover every app. After the update, look at the limits of an app you connect again: gbrain auth rescope --id <id> shows them.
