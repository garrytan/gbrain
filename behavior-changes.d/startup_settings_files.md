---
kind: action
---
gbrain now starts without the bunfig.toml, tsconfig.json and jsconfig.json of the current folder, and takes only accepted names from its .env (GBRAIN_SOURCE, GBRAIN_BRAIN_ID, provider API keys, and settings for output, time limits and sizes). If gbrain prints "[env] Ignoring NAME", put that setting in ~/.gbrain/.env or export it. On Alpine Linux, a gbrain installed with bun needs env from GNU coreutils: run apk add coreutils once.
