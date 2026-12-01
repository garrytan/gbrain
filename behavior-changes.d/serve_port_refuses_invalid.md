---
kind: fix
---
gbrain serve --http now refuses a --port outside 1 to 65535 with invalid_params and exit 2, before it opens the brain. Before, --port 0 started the server on 3131, 1e3 or 1.5 started it on port 1, and -1 or 70000 failed later with Invalid URL or serve_port_in_use. If a supervisor or script passes such a value, fix it or leave --port out for 3131.
