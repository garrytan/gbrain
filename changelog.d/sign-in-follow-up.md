**The steps GBrain names for a saved sign-in lead to the right one.** Found by @DaCal90.

### Fixed
- When a second ChatGPT or Claude sign-in expires, the steps for a new cookie name it (`--account work`). Before, following them replaced the first one. `gbrain creds set` does the same.
- If `gbrain services` keeps a login under the same name as a Slack or Fireflies sign-in, GBrain no longer tells you to remove it. It says how to give that login another name.
- An Apple Contacts sync that uses the iMessage token now counts as its first use, so the readable copy goes.
- When Git would commit `credentials.json`, GBrain says that this is why a sign-in isn't encrypted yet, and what to do.
