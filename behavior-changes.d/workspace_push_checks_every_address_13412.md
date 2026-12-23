---
kind: breaking
exception: security
---
gbrain no longer pushes your agent workspace when the Git settings of its `origin` name more than one repository. `git remote get-url --push --all origin` lists them. If you mirror your workspace on purpose, give the mirror its own remote and push there yourself. In a cloud sandbox, a new session that doesn't push your workspace now says so and names the command to run. It does not push by itself yet.
