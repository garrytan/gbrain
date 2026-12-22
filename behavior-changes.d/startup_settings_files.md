---
kind: action
---
gbrain now starts without the bunfig.toml, tsconfig.json and jsconfig.json of the current folder. From the folder's .env it takes only GBRAIN_SOURCE, GBRAIN_BRAIN_ID and settings for output, time limits and sizes, and no longer a provider key such as OPENAI_API_KEY. If your key is only in a project's .env, search there runs without that provider until you move the key to ~/.gbrain/.env or export it. gbrain names each setting it ignores, and gbrain doctor --only folder_env_names lists them, also for the folders cron starts gbrain in. On Alpine Linux, a gbrain installed with bun needs env from GNU coreutils: run apk add coreutils once.
