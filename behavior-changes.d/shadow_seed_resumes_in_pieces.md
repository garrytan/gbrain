---
kind: add
---
gbrain engine shadow seed now copies the brain in short pieces of at most 60 seconds each and records its progress, so a seed that stopped resumes from its last checkpoint when you run it again instead of refusing the partial store. --restart still starts over. status shows a seed that did not finish, and start refuses it until the seed finishes. A disk check runs first; --skip-disk-check skips it. The pieces are not one snapshot: shadow mode's follower and its first full reconcile catch up writes made during the seed, and seed.json lists anything they cannot.
