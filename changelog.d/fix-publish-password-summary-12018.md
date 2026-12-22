---
important: security
---
**When an agent publishes a page with a password, it no longer writes the password into the chat.**

<!-- behavior-change: publish_password_not_in_chat_12018 -->

### Fixed
- The publish skill's summary had a `Password:` line, so the agent repeated the password in the chat, and the chat could end up in the conversation archive. The summary now says only whether the file is encrypted. The generated password goes into a file that only your account can read, and the agent tells you where it is. Contributed by @Dimooyoyo (#12018) and @Masashi-Ono0611 (#12023).

**If an agent published a page with a password for you before this version,** the password may still be in that chat and in your archive. If other people can read either one, publish the page again with a new password and take the old copies down. A copy you already sent still opens with the old password.
