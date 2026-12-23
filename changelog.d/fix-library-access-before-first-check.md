**OpenClaw removes archive text whose access ended before its first check.**

### Fixed

- When someone's access to a reference library ends right after an OpenClaw conversation read it over a connection, and before OpenClaw checks access for the first time, the text and the replies based on it are now removed from the conversation like any other lost access. They used to stay. Each excerpt read over a connection now carries a short stamp of who could read it at that moment; the stamp names nobody.
