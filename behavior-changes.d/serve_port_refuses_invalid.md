---
kind: fix
---
gbrain serve now refuses any --port outside 1 to 65535 with invalid_params and exit 2 before opening the brain (on both HTTP and stdio invocations). Previously, --port 0 started on 3131, 1e3 or 1.5 started on port 1, -1 or 70000 failed after connecting, and stdio ignored numeric --port values. Update any supervisor or script passing an out-of-range port, or omit --port to use 3131.
