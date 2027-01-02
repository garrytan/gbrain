---
kind: fix
---
gbrain think --take no longer adds the take when the answer was made from something that not every reader of the anchor page can see, such as a private page, a private fact or another person's take. The answer is still printed, the warning TAKE_SKIPPED_PRIVATE_INPUT says why, and the command exits 1 like for any other take that was not written. To keep the answer, use --save, which saves it private, or name a private page with --anchor. Answers made from open pages, from the anchor page itself or from takes you already hold on open pages work as before.
